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

    // Auto-approve: if admin sends a message containing a 6-char access code
    if (gate === GateTypes.Admin) {
      const codeMatch = msg.text.trim().match(/\b([A-Z0-9]{6})\b/)
      if (codeMatch) {
        const user = this.deps.access.approve(codeMatch[1])
        if (user) {
          accessLog.info(`admin approved user ${user.userId} with code ${codeMatch[1]}`)
          await this.deps.channel.send(msg.channel, user.userId, `🎉 Access granted! Send me a message.`)
          await send(`✅ User ${user.userId} approved.`)
          return { action: "handled" }
        }
      }
    }

    // Command routing. Another agent's question is a question: a text that
    // starts with a slash is not a command of somebody sitting in this chat.
    let passthrough: string | undefined
    if (gate !== GateTypes.Colleague) {
      const cmdResult = await this.deps.commands.handle(
        {
          from: msg.from,
          channel: msg.channel,
          sessionId,
          text: msg.text,
          isAdmin,
          ...(gate === GateTypes.Member ? { admitted: true } : {}),
        },
        send,
      )
      if (cmdResult.handled && !cmdResult.passthrough) return { action: "handled" }
      passthrough = cmdResult.passthrough
    }

    // Access check: only a visitor is put to the strategy. An administrator
    // the hub vouches for is in no list of it, a colleague's question was
    // let through by Ranch, and so were a signed-in console person (RANCH-88)
    // and a visitor with a share link (RANCH-148).
    if (gate === GateTypes.Visitor && !this.deps.access.isAllowed(msg.from)) {
      const user = this.deps.access.getUser(msg.from) ?? this.deps.access.registerPending(msg.from)
      accessLog.info(`denied: ${msg.from}`)
      await send(`🔒 Access denied.\n\nSend this code to the bot owner to get access:\n\n🔑 *${user.accessCode}*`)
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
      log.child(decision.taskId.slice(0, 6)).info(`← join: "${msg.text.slice(0, 40)}"`)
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

  private isStopCommand(text: string): boolean {
    const normalized = text.trim().toLowerCase().replace(/[.!?,;:]+$/, "")
    return this.deps.stopPhrases.has(normalized)
  }
}
