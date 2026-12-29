import { getMessageImages, type Message } from "../../../setup/channel"
import type { Event } from "../../../setup/event"
import type { SessionModule } from "../../../agent/session/session.module"
import { SECTION_SEPARATOR, type AgentModule, type IPromptBreakdown, type IPromptSection } from "../../../agent/agent/agent.module"
import type { SkillModule } from "../../../agent/skill/skill.module"
import type { SecretModule } from "../../../setup/secret/secret.module"
import type { MemoryModule } from "../../../agent/memory/memory.module"
import type { ChannelModule } from "../../../setup/channel/channel.module"
import type { ActivityService } from "../../../bot/activity/domain/activity.service"
import type { LlmModule } from "../../../setup/llm/llm.module"
import type { LoopModule } from "../../loop/loop.module"
import type { TaskManager } from "../../../agent/task/domain/task.service"
import type { Task } from "../../../agent/task/domain/task.gateway"
import type { Tool } from "../../../agent/tool"
import { ToolService } from "../../../agent/tool/domain/tool.service"
import type { AccessModule } from "../../../bot/access/access.module"
import type { IAgentConfig } from "../../init"
import { buildResourceHintPrompt } from "../../loop/domain/prompts/resource-hint.prompt"
import { CITATIONS_PROMPT } from "../../../agent/agent/domain/prompts/citations"
import { truncateStrings } from "../../../agent/session/domain/compaction.service"
import { capPayload, fitEventsToBudget } from "../../../agent/session/domain/contextBudget"
import { isSkillEvent, skillEvent } from "../../../agent/skill/domain/skillEvent"
import type { InstinctModule } from "../../../agent/instinct"
import { limitForUserEvent, truncateUserText } from "./messageTruncation"
import { actorOfMessage, type IActor } from "../../../setup/mcp/domain/actor"
import { audienceOf, type IAudience } from "../../../agent/agent/domain/prompts/audience.prompt"
import { buildToolServersPrompt, type IPromptToolServer } from "../../../agent/agent/domain/prompts/toolServers.prompt"
import { turnIsAdmin, turnIsStranger } from "./turnOrigin"
import { isMcpTool, strangerTools } from "../../../agent/tool/domain/toolEnabled"
import { randomUUID } from "crypto"
import { createLogger } from "../../../setup/logger"

const log = createLogger("runtime")

interface RuntimeDeps {
  session: SessionModule
  agent: AgentModule
  skills: SkillModule
  secrets: SecretModule
  memory: MemoryModule
  channel: ChannelModule
  activity: ActivityService
  llm: LlmModule
  loop: LoopModule
  tasks: TaskManager
  tools: Tool[]
  access: AccessModule
  agentDir: string
  config: IAgentConfig
  /** Learned behaviours rendered into the prompt (CLEAN-150 US3). */
  instincts?: InstinctModule
  /**
   * Narrows a turn's tools to what a per-caller server lists for this actor
   * (CLEAN-232; `McpModule.scopeTools`). Absent, every turn sees the registry.
   */
  scopeTools?: (tools: Tool[], actor: IActor) => Promise<Tool[]>
  /**
   * Gives the tool servers that are not connected one attempt before the
   * turn's tools are read (CLEAN-245; `McpModule.settle`). It answers within
   * its own budget and puts a recovered server's tools into `tools`.
   */
  settleTools?: () => Promise<void>
  /**
   * The tool servers as they are now (`McpModule.state().servers`). A turn
   * with one missing tells the model which, so it does not answer in its
   * place (CLEAN-245).
   */
  toolServers?: () => IPromptToolServer[]
}

export class RuntimeService {
  /** Latest prompt accounting per session, for `/context` and `agent_status`. */
  private lastBreakdown = new Map<string, IPromptBreakdown>()

  constructor(private deps: RuntimeDeps) {}

  /**
   * Start a fire-and-forget task for this message.
   *
   * `isInternal`: nobody is waiting on a channel. `selfStarted`: the cron or
   * heartbeat module emitted the turn; the caller states it (`turnFlags`),
   * it is never read off `msg.from`, and it defaults to "no" (CLEAN-232).
   * Only such a turn is the agent's own: a recovered turn is internal and
   * still its sender's, with the tools and the standing its sender has.
   *
   * `wasStranger`: for a recovered turn, what was decided when it started
   * (RANCH-148). The message it is rebuilt from has lost the token that said
   * a signed-in person is no stranger.
   */
  execute(msg: Message, sessionId: string, isInternal: boolean, selfStarted = false, wasStranger?: boolean): void {
    const labelLen = this.deps.config.taskLabelLength
    const taskLabel = msg.text.slice(0, labelLen) + (msg.text.length > labelLen ? "…" : "")
    const senderIsAdmin = this.deps.access.isAdmin(msg.from)
    // An administrator by the hub's word as well as by the configured ids
    // (CLEAN-236); another agent's question is never one.
    const isAdmin = turnIsAdmin(msg, senderIsAdmin, selfStarted === true)
    // Who Ranch is told this turn is for (CLEAN-232): the token on the
    // message, the runtime's own word that it started the turn, or the
    // access list's answer for the sender.
    const actor = actorOfMessage(msg, selfStarted === true, senderIsAdmin)
    const isStranger = wasStranger ?? turnIsStranger(isAdmin, actor, () => this.deps.access.isAllowed(msg.from))
    // Only a person a token proves is described to the model; a trusted
    // party and a guest keep the prompt they had.
    const audience = audienceOf(actor, msg.acting, msg.user?.email)

    // Hands back the wire message id when the channel mints one (bridle), so
    // the loop can attach a bubble's sources to it (CLEAN-138).
    const send = async (
      text: string,
      parts?: import("../../../setup/channel").MessagePart[],
    ): Promise<string | void> => {
      if (msg.channel !== "internal") {
        return this.deps.channel.send(msg.channel, msg.from, text, parts)
      }
    }

    // Capability-gated like `thinking`: only a client that said it can draw
    // a source list is asked to cite, told which numbers exist, and sent the
    // `sources` event. Everyone else gets plain text (CLEAN-138, FR-036).
    const citeSources = !isInternal && msg.channel !== "internal" && msg.capabilities?.includes("sources") === true

    // Bridle debug snapshots target the same browser client that sent the
    // user message. Non-bridle channels skip this — the channel module
    // no-ops if the channel isn't bridle anyway, but we avoid the call.
    const sendDebug = msg.channel === "bridle"
      ? (payload: import("../../../setup/channel").IBridleDebugPayload) => {
          this.deps.channel.sendBridleDebug(msg.from, payload)
        }
      : undefined

    this.deps.tasks.start(sessionId, taskLabel, async (task: Task) => {
      try {
        const tid = task.id.slice(0, 6)
        log.child(tid).info(`← "${taskLabel}"`)

        this.deps.activity.set({
          taskId: task.id,
          label: taskLabel,
          userId: msg.from,
          channel: msg.channel,
          text: msg.text,
          startedAt: Date.now(),
          lastStep: "started",
          isStranger,
        })

        // Skill retention is counted in turns of the session (CLEAN-150 US2).
        const turn = this.deps.skills.nextTurn(sessionId)
        const history = await this.buildHistory(msg, sessionId, task.id, turn, isAdmin)
        const visibleTools = await this.visibleToolsFor(isAdmin, actor, isStranger)
        const toolingPrompt = ToolService.buildToolingPromptFrom(visibleTools, { core: this.deps.config.tools.coreCatalogue })
        const systemPrompt = await this.buildPrompt(msg, tid, toolingPrompt, isAdmin, sessionId, citeSources, audience, isStranger)
        const breakdown = this.lastBreakdown.get(sessionId)
        // Skills carried over from earlier turns count as on-demand context too.
        for (const evt of history) {
          const skillName = (evt.data as { skill?: string })?.skill
          if (evt.type === "summary" && skillName) {
            breakdown?.onDemand.push({ kind: "skill", name: skillName, chars: String((evt.data as { text?: string }).text ?? "").length })
          }
        }

        await this.deps.loop.service.run({
          turn,
          breakdown,
          onDemandLoad: (load) => { this.lastBreakdown.get(sessionId)?.onDemand.push(load) },
          task,
          sessionId,
          agentDir: this.deps.agentDir,
          from: msg.from,
          ...(msg.user ? { user: msg.user } : {}),
          ...(msg.origin ? { origin: msg.origin } : {}),
          ...(msg.acting ? { acting: msg.acting } : {}),
          actor,
          channel: msg.channel,
          isInternal,
          systemPrompt,
          history,
          tools: visibleTools,
          send,
          streamSend: (ch, to, streamer) => this.deps.channel.streamSend(ch, to, streamer),
          sendTyping: !isInternal && msg.channel !== "internal"
            ? () => { void this.deps.channel.sendTyping(msg.channel, msg.from) }
            : undefined,
          // Capability-gated: only clients that advertised `thinking` on the
          // triggering message get live reasoning steps (research D6).
          sendThinking: !isInternal && msg.channel !== "internal" && msg.capabilities?.includes("thinking")
            ? (turnId, step) => { void this.deps.channel.sendThinking(msg.channel, msg.from, turnId, step) }
            : undefined,
          citeSources,
          sendSources: citeSources
            ? (messageId, text, sources) => { void this.deps.channel.sendSources(msg.channel, msg.from, messageId, text, sources) }
            : undefined,
          agentConfig: this.deps.config,
          reloadSkills: () => this.deps.skills.reload().then(() => undefined),
          access: this.deps.access,
          isAdmin,
          isStranger,
          channels: this.deps.channel,
          sendDebug,
        })

        this.deps.session.touch(sessionId)
        this.deps.activity.clear()
        // This task is done; a sibling task of the session may not be.
        this.deps.memory.flushAndCompact(
          sessionId, history, this.deps.llm, this.deps.session,
          this.deps.config.session.compactionThreshold, this.deps.config.session.compactionBytesThreshold,
          this.deps.tasks.inFlight(sessionId),
          !isStranger,
        )
        this.deps.memory.reviewMemory(sessionId, this.deps.llm, this.deps.session, { isAdmin, isStranger })

      } catch (err) {
        log.child(task.id.slice(0, 6)).error("unhandled", err)
        this.deps.activity.clear()
        try {
          if (!isInternal) await this.deps.channel.send(msg.channel, msg.from, "⚠️ Something went wrong. Please try again.")
        } catch { /* ignore */ }
      }
    }, { internal: isInternal })
  }

  /**
   * The tools of one turn: the registry without admin-only tools for a
   * non-admin, only the short list for a stranger (RANCH-148), and then, for a server that lists per caller
   * (Ranch's own, CLEAN-232), exactly what it lists for this actor.
   */
  private async visibleToolsFor(isAdmin: boolean, actor: IActor, isStranger: boolean): Promise<Tool[]> {
    // First: a server that came back is in the registry before it is read.
    await this.deps.settleTools?.().catch((err) => {
      log.warn(`tool servers could not be tried before this turn: ${(err as Error).message}`)
    })
    const base = isAdmin ? this.deps.tools
      : isStranger ? strangerTools(this.deps.tools)
      : this.deps.tools.filter(t => !t.adminOnly)
    if (!this.deps.scopeTools) return base
    try {
      return await this.deps.scopeTools(base, actor)
    } catch (err) {
      // The scoper answers for its own failures (no Ranch tools, a warning);
      // if it throws anyway, the unscoped list would be everyone's tools.
      log.warn(`tool scoping failed, MCP tools left out of this turn: ${(err as Error).message}`)
      return base.filter(t => !isMcpTool(t.name))
    }
  }

  private buildChannelContext(msg: Message): string | undefined {
    const { channel, metadata } = msg
    if (channel === "internal") return undefined

    if (channel === "telegram") {
      const isGroup = metadata?.isGroup as boolean | undefined
      const username = metadata?.username as string | undefined
      const fromName = metadata?.fromName as string | undefined
      const chatTitle = metadata?.chatTitle as string | undefined

      if (isGroup) {
        const groupDesc = chatTitle ? `"${chatTitle}"` : "a group"
        const sender = fromName ?? (username ? `@${username}` : "someone")
        return `You are responding in a Telegram group chat ${groupDesc}. This message is from ${sender}.`
      }

      const firstName = metadata?.firstName as string | undefined
      const lastName = metadata?.lastName as string | undefined
      const languageCode = metadata?.languageCode as string | undefined
      const isPremium = metadata?.isPremium as boolean | undefined

      const fullName = [firstName, lastName].filter(Boolean).join(" ")
      const who = fullName
        ? `${fullName}${username ? ` (@${username})` : ""}`
        : username ? `@${username}` : "a user"
      const notes: string[] = []
      if (languageCode) notes.push(`their Telegram client language is "${languageCode}"`)
      if (isPremium) notes.push("they have Telegram Premium")
      const suffix = notes.length ? ` Note: ${notes.join("; ")}.` : ""

      // Timezone: the Bot API exposes none, so we ask once and persist it in
      // memory. Current UTC lets the agent convert to the user's local time
      // once it knows their zone.
      const nowUtc = new Date().toISOString().slice(0, 16).replace("T", " ")
      const tzHint =
        ` The current time is ${nowUtc} UTC. If you don't already know this user's timezone` +
        ` (check your Memory / Recent Notes above), ask them once — naturally, when timing is` +
        ` relevant — then save it via memory_save as \`[fact] User timezone: <IANA name>\` and` +
        ` use it for any time- or date-sensitive replies.`
      return `You are responding via Telegram (direct message) with ${who}.${suffix}${tzHint}`
    }

    if (channel === "bridle") return "You are responding via the Bridle web embed."
    if (channel === "slack") return "You are responding via Slack."
    return `You are responding via ${channel}.`
  }

  private async buildHistory(msg: Message, sessionId: string, taskId: string, turn: number, isAdmin: boolean): Promise<Event[]> {
    // Append user message as shared context
    const userEvent: Event = {
      // On bridle the message id is minted by the person's browser and rides
      // the whole way here. Keeping it as the event id makes the bubble on
      // screen and the transcript entry one message, so a reload can tell
      // "already saved" from "never arrived" without guessing by text
      // (CLEAN-102). Other channels' ids are not unique across a session.
      id: msg.channel === "bridle" && msg.id ? msg.id : randomUUID(),
      type: "user",
      ts: Date.now(),
      // Attachment references persist with the turn so transcript replays
      // can re-link the stored files. LLM prompt builders read only
      // data.text / data.images, so the extra key never reaches the model.
      data: {
        text: msg.text,
        from: msg.from,
        ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
        ...(msg.scheduled ? { scheduled: true } : {}),
      },
    }
    await this.deps.session.append(sessionId, userEvent)

    const history = await this.deps.session.readForTask(sessionId, taskId)

    // Inject images into the last user event (in-memory only)
    const images = getMessageImages(msg)
    if (images.length) {
      const lastUserEvent = history[history.length - 1]
      if (lastUserEvent && lastUserEvent.type === "user") {
        (lastUserEvent.data as Record<string, unknown>).images = images
      }
    }

    // Truncate very long user messages to avoid slow LLM processing. A turn
    // that carried an attachment gets a much larger cap: the API already
    // bounded that preview on its way in, and cutting it again left the model
    // a fragment of sheet one. See messageTruncation.ts.
    //
    // `attachments` is read off the persisted event, not the live Message, so
    // a replayed history keeps the same cap it was written under.
    const messageLimits = this.deps.config.message
    for (const evt of history) {
      if (evt.type === "user") {
        const d = evt.data as Record<string, unknown>
        const text = d.text as string | undefined
        if (!text) continue
        const hasAttachments = Array.isArray(d.attachments) && d.attachments.length > 0
        d.text = truncateUserText(text, limitForUserEvent(hasAttachments, messageLimits))
      }
    }

    // Cap tool_call / tool_result payloads sent to the LLM. Raw API responses
    // (catalogs, page dumps, CDN URLs) can be tens of KB each; a handful of
    // them blows the model's context window even when the event COUNT is well
    // below the compaction threshold. The full payload stays on disk for
    // retrieval — only the in-memory copy handed to the model is trimmed.
    //
    // The cap has to clear a `query_attachment` read: that tool is how the
    // model gets exact cells once the inline preview runs out, so trimming
    // its result puts it back to estimating.
    //
    // Per string first, then in total (CLEAN-124): an MCP catalogue is
    // thousands of short strings that each pass the per-string cap and
    // together do not.
    const maxToolOutputChars = this.deps.config.tools.maxOutputChars
    for (const evt of history) {
      if (evt.type === "tool_call" || evt.type === "tool_result") {
        evt.data = capPayload(truncateStrings(evt.data, maxToolOutputChars), maxToolOutputChars)
      }
    }

    // And the whole history has a ceiling of its own, so one session that
    // compaction could not shrink (it needs the model too, and the model
    // refused the oversized prompt) does not fail every turn from then on.
    const fitted = fitEventsToBudget(history, this.deps.config.session.contextBudgetChars)
    if (fitted.dropped > 0) {
      log.warn(`session ${sessionId}: ${fitted.dropped} events left out to fit ${this.deps.config.session.contextBudgetChars} chars`)
    }

    // Skills the model pulled in on earlier turns ride ahead of the
    // conversation while they are retained (CLEAN-150 US2). They are never
    // persisted — only the fact of loading is — so a fresh copy of the body
    // goes in each turn, after the archive summary if there is one.
    const events = fitted.events.filter(e => !isSkillEvent(e))
    const active = this.deps.skills.activeFor(sessionId, turn, isAdmin)
    if (active.length > 0) {
      const insertAt = events[0]?.type === "summary" ? 1 : 0
      events.splice(insertAt, 0, ...active.map(skillEvent))
    }
    return events
  }

  private async buildPrompt(msg: Message, tid: string, toolingPrompt: string, isAdmin: boolean, sessionId: string, citeSources: boolean, audience: IAudience | undefined, isStranger: boolean): Promise<string> {
    const secretKeys = await this.deps.secrets.list().catch(() => [] as string[])
    const dailyMemory = this.deps.memory.readRecentDaily()

    // The skills this sender may read — pass summaries to system prompt catalog.
    // A skill marked `audience: admin` is not among them for anybody else, so it
    // is neither listed nor injected below (CLEAN-232).
    const allSkills = this.deps.skills.visibleTo(isAdmin)
    // Summaries carry the reason when a skill cannot be loaded (missing env or binary).
    const skillSummaries = this.deps.skills.summaries(isAdmin)

    // One-shot resource-status hint: if the previous LLM turn for this
    // session was delayed (retries, rate limit, overload, >30s), nudge the
    // agent to inspect resources. `consume` removes the entry so the hint
    // fires exactly once per delayed turn.
    let extraHint: string | undefined
    const tracker = this.deps.loop.service.lastTurnStats
    if (tracker.wasDelayed(sessionId)) {
      const stats = tracker.consume(sessionId)
      if (stats) {
        extraHint = buildResourceHintPrompt(stats)
        log.child(tid).info(`injecting resource hint (elapsed=${stats.elapsedMs}ms retries=${stats.retries} 429=${stats.rateLimited} overload=${stats.overloaded})`)
      }
    }

    const built = await this.deps.agent.buildPrompt({
      userId: msg.from,
      toolingPrompt,
      secretKeys,
      dailyMemory,
      skills: skillSummaries,
      isAdmin,
      isStranger,
      extraHint,
      integratorPrompt: msg.prompt,
      channelContext: this.buildChannelContext(msg),
      // Who the turn is for, and how to say no (CLEAN-232).
      ...(audience ? { audience } : {}),
      // Only a client that can draw sources is asked to cite (CLEAN-138).
      ...(citeSources ? { citationsPrompt: CITATIONS_PROMPT } : {}),
      instincts: this.deps.instincts?.render(),
      toolServersPrompt: buildToolServersPrompt(this.deps.toolServers?.() ?? []),
    })
    let systemPrompt = built.prompt
    const sections = [...built.sections]

    // Inject full content for always-on skills
    const injected = new Set<string>()
    let alwaysChars = 0
    for (const skill of allSkills) {
      if (skill.metadata?.always) {
        const block = `## Skill: ${skill.name}\n\n${skill.content}`
        systemPrompt += SECTION_SEPARATOR + block
        alwaysChars += block.length
        injected.add(skill.name)
        log.child(tid).info(`skill(always): ${skill.name}`)
      }
    }
    if (alwaysChars > 0) sections.push({ name: "alwaysSkills", chars: alwaysChars })

    // Inject full content for message-matched skill (skip if already injected)
    const matched = this.deps.skills.select(msg.text, isAdmin)
    if (matched && !injected.has(matched.name)) {
      const block = `## Active Skill: ${matched.name}\n\n${matched.content}`
      systemPrompt += SECTION_SEPARATOR + block
      sections.push({ name: "activeSkill", chars: block.length })
      log.child(tid).info(`skill: ${matched.name}`)
    }

    this.lastBreakdown.set(sessionId, this.toBreakdown(systemPrompt.length, sections))
    return systemPrompt
  }

  /** The system-prompt accounting of the latest turn in a session (CLEAN-150 US2). */
  getLastBreakdown(sessionId: string): IPromptBreakdown | undefined {
    return this.lastBreakdown.get(sessionId)
  }

  /** Section sizes against `contextBudget`; sections without a configured budget are never "over". */
  private toBreakdown(total: number, sections: IPromptSection[]): IPromptBreakdown {
    const budgets = this.deps.config.contextBudget.sections as Record<string, number | undefined>
    return {
      total,
      budget: this.deps.config.contextBudget.total,
      sections: sections.map(s => {
        const budget = budgets[s.name]
        return { ...s, ...(budget !== undefined ? { budget } : {}), over: budget !== undefined && s.chars > budget }
      }),
      onDemand: [],
    }
  }
}
