import type { RouteResult } from "./bot.types"
import type { Message } from "../../../setup/channel"
import type { AccessModule } from "../../access/access.module"
import type { CommandService } from "../../command/domain/command.service"
import type { TaskManager } from "../../../agent/task/domain/task.service"
import type { RouterService } from "../../../agent/router/domain/router.service"
import type { SessionModule } from "../../../agent/session/session.module"
import type { ChannelModule } from "../../../setup/channel/channel.module"
import type { Event } from "../../../setup/event"
import { randomUUID } from "crypto"
import { createLogger } from "../../../setup/logger"
import { turnIsAdmin } from "../../../runtime/runtime/domain/turnOrigin"
import { GateTypes, gateFor } from "./gate"
import { HUB_SILENT_WORDS, chatKindOf, refusalWords, writerOf } from "./door"
import { tellLetIn } from "../../access/domain/letIn"
import { textForLog } from "../../access/domain/accessCode"

const accessLog = createLogger("access")
const log = createLogger("bot")

interface BotDeps {
  access: AccessModule
  commands: CommandService
  tasks: TaskManager
  router: RouterService
  session: SessionModule
  channel: ChannelModule
  stopPhrases: Set<string>
}

export class BotService {
  constructor(private deps: BotDeps) {}

  /** Update the stop-phrase set after construction (e.g. after an agent.config.json reload). */
  updateStopPhrases(stopPhrases: Set<string>): void {
    this.deps.stopPhrases = stopPhrases
  }

  async route(msg: Message, sessionId: string): Promise<RouteResult> {
    const send = (text: string, parts?: import("../../../setup/channel/domain/channel.types").MessagePart[]) =>
      this.deps.channel.send(msg.channel, msg.from, text, parts)

    // Who is at the door, decided once (CLEAN-236, `gateFor`). A message a
    // channel delivered is never the agent's own turn, so `selfStarted` is
    // false here.
    const isAdmin = turnIsAdmin(msg, this.deps.access.isAdmin(msg.from), false)
    const gate = gateFor(msg, isAdmin)

    // Auto-approve: if admin sends a message containing a 6-char access code.
    // The chat is told in its own messenger (RANCH-128), not where the
    // administrator wrote; a record from before the messenger was noted is
    // told there, as it was.
    if (gate === GateTypes.Admin) {
      const codeMatch = msg.text.trim().match(/\b([A-Z0-9]{6})\b/)
      if (codeMatch) {
        const user = this.deps.access.approve(codeMatch[1])
        if (user) {
          accessLog.info(`admin approved user ${user.userId}`)
          await tellLetIn(this.deps.channel, user, msg.channel)
          await send(`✅ User ${user.userId} approved.`)
          return { action: "handled" }
        }
      }
    }

    // A person Ranch signed in confirms their own chat (RANCH-128): a console
    // message with their acting token whose whole text is the code that chat
    // was given. Not a share visitor or an embed, which carry no token, and
    // `user.id` alone proves nothing: an embed's token carries one too. A
    // text that equals no such code goes on as any other message. Only where
    // the hub answers the question about a messenger message: that question
    // is what takes the chat out again once the account loses the agent. On
    // a hub that is never asked the chat would stay for good, so there a
    // code stays a bot administrator's, as in 0.47.0.
    if (gate === GateTypes.Member && msg.acting?.token && msg.user?.id && this.deps.channel.bridleAnswersMessenger()) {
      const user = this.deps.access.confirmOwn(msg.text, msg.user.id)
      if (user) {
        accessLog.info(`${user.channel} chat ${user.userId} confirmed as their own by ${msg.user.id}`)
        await tellLetIn(this.deps.channel, user)
        await send("Done. That chat can write to this agent now.")
        return { action: "handled" }
      }
    }

    // Access check, before commands (RANCH-128): a chat that is not let in
    // gets its code on any message, the start command included, and nothing
    // else. Only a visitor is put to the strategy. An administrator the hub
    // vouches for is in no list of it, a colleague's question was let
    // through by Ranch, and so were a signed-in console person (RANCH-88)
    // and a visitor with a share link (RANCH-148).
    if (gate === GateTypes.Visitor && !this.deps.access.isAllowed(msg.from)) {
      accessLog.info(`denied: ${msg.from}`)
      // A scheduled job is nobody writing: it is given no code, and the one
      // the chat was told stays that chat's.
      if (msg.scheduled) return { action: "handled" }
      const kind = chatKindOf(msg)
      const user = this.deps.access.registerPending(msg.from, { channel: msg.channel, private: kind === "private" })
      // A private chat is sent to Ranch with its code only where the code is taken there.
      const told = kind === "private" && !this.deps.channel.bridleAnswersMessenger() ? undefined : kind
      await send(refusalWords(user.status === "pending" ? user.accessCode : undefined, told))
      return { action: "handled" }
    }

    // Command routing. Another agent's question is a question: a text that
    // starts with a slash is not a command of somebody sitting in this chat.
    let passthrough: string | undefined
    if (gate !== GateTypes.Colleague) {
      const cmdResult = await this.deps.commands.handle(
        { from: msg.from, channel: msg.channel, sessionId, text: msg.text, isAdmin },
        send,
      )
      if (cmdResult.handled && !cmdResult.passthrough) return { action: "handled" }
      passthrough = cmdResult.passthrough
    }

    // A messenger message is asked about before the model is (RANCH-128):
    // Ranch counts it, and says when the account behind the chat no longer
    // reaches the agent. Not a console message, which the hub saw itself;
    // not a bot administrator's chat; not a command answered above without
    // the model, nor a stop, which is answered below without it.
    if (
      msg.channel !== "bridle" && gate !== GateTypes.Admin
      && (passthrough || !this.isStopCommand(msg.text))
      && await this.refusedByHub(msg, send)
    ) {
      return { action: "handled" }
    }

    // A command the model answers is routed like any other question.
    if (passthrough) return { action: "passthrough", text: passthrough }

    // Stop detection: cancel all running tasks
    if (this.isStopCommand(msg.text)) {
      const cancelled = this.deps.tasks.cancelAll(sessionId)
      this.deps.router.clear(sessionId)
      if (cancelled > 0) {
        await send(`Stopped ${cancelled} task${cancelled > 1 ? "s" : ""}.`)
      }
      return { action: "handled" }
    }

    // LLM-backed router: classify message as new / join existing / ambiguous-ask.
    // Internal tasks (crash recovery, cron, heartbeat) are hidden — they run silently
    // and must never appear in user-facing disambiguation prompts.
    const runningTasks = this.deps.tasks.getRunningBySessionId(sessionId)
      .filter(t => !t.internal)
      .map(t => ({
        id: t.id,
        label: t.label,
      }))
    const decision = await this.deps.router.route(sessionId, msg.text, runningTasks)

    if (decision.kind === "ask") {
      await send(decision.question)
      return { action: "handled" }
    }

    if (decision.kind === "join") {
      const injected = this.deps.tasks.inject(decision.taskId, msg.text)
      if (!injected) {
        // Task finished between router decision and inject — treat as new
        return { action: "new-task" }
      }
      log.child(decision.taskId.slice(0, 6)).info(`← join: "${textForLog(msg.text, 40)}"`)
      const userEvent: Event = {
        id: randomUUID(),
        type: "user",
        ts: Date.now(),
        data: { text: msg.text, from: msg.from, ...(msg.scheduled ? { scheduled: true } : {}) },
      }
      await this.deps.session.append(sessionId, userEvent)
      return { action: "join", taskId: decision.taskId }
    }

    return { action: "new-task" }
  }

  /**
   * Whether the hub refuses a messenger message (RANCH-128; ranch
   * `specs/055-agent-connections/contracts/runtime.md` §2). Asked only where
   * the hub said it answers: on any other hub nothing is asked and the
   * message goes on, as it always did. A refusal is told in the hub's own
   * sentence, as received. No answer in time is a refusal too.
   */
  private async refusedByHub(msg: Message, send: (text: string) => Promise<unknown>): Promise<boolean> {
    if (!this.deps.channel.bridleAnswersMessenger()) return false
    const admission = this.deps.access.admission(msg.from)
    const answer = await this.deps.channel.askBridleAboutMessenger({
      channel: msg.channel,
      from: writerOf(msg),
      ...admission,
    })
    if (answer.admitted) return false
    // The account behind the chat lost the agent: the chat is a newcomer
    // again. Only a chat an account confirmed: nobody's reach decides about
    // the people a bot administrator let in, whatever the hub says of an end.
    const forgotten = answer.ended === true && admission.by !== undefined && this.deps.access.forget(msg.from)
    accessLog.info(
      `not answered: ${msg.from}, ${answer.line ? "refused by the hub" : "the hub gave no answer"}` +
      (forgotten ? "; its access has ended and it is forgotten" : ""),
    )
    await send(answer.line ?? HUB_SILENT_WORDS)
    return true
  }

  private isStopCommand(text: string): boolean {
    const normalized = text.trim().toLowerCase().replace(/[.!?,;:]+$/, "")
    return this.deps.stopPhrases.has(normalized)
  }
}
