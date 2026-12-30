import type { IChannelGateway } from "../../../domain/channel.gateway"
import {
  MessagePartTypes,
  buildMessage,
  streamedInterim,
  streamedText,
  type Streamer,
  ASSISTANT_LEVELS,
  type IActing,
  type IHandover,
  type IMessageAttachment,
  type IMessengerAnswer,
  type IMessengerQuestion,
  type IThinkingStep,
  type Message,
  type MessagePart,
  type IMessageUiPart,
  type IMessageUiSubmitPart,
} from "../../../domain/channel.types"
import { isSilentReply, isSilentReplyPrefix } from "../../../../../agent/agent/domain/silentReply"
import type { SessionActivity } from "../../../../../agent/session/domain/activity"
import type { IJobFailure } from "../../../../../runtime/runtime/domain/cronTurn"
import type { ISource } from "../../../../../runtime/loop/domain/loop.types"
import { randomUUID } from "crypto"
import { io, type Socket } from "socket.io-client"
import { createLogger } from "../../../../logger"
import { hubHandshake } from "../../../../hub/hubAuth"

const log = createLogger("bridle")

/** Wire part shape from the bridle protocol — superset of every type we
 *  speak with the hub. Field presence depends on `type`. */
interface WirePart {
  type: "text" | "image" | "file" | "ui" | "ui_submit"
  // text
  text?: string
  // image
  base64?: string
  mediaType?: string
  // file
  url?: string
  name?: string
  mimeType?: string
  // ui (agent → browser)
  uiId?: string
  components?: unknown[]
  submit?: { label?: string }
  // ui_submit (browser → agent)
  values?: Record<string, unknown>
}

/** Convert bridle wire parts → runtime MessagePart[]. Handles the full
 *  set; unknown types are dropped silently to stay forward-compatible
 *  with whatever the next SDK release adds. */
function wirePartsToMessageParts(wireParts: WirePart[]): MessagePart[] {
  const out: MessagePart[] = []
  for (const part of wireParts) {
    switch (part.type) {
      case "text":
        if (typeof part.text === "string") {
          out.push({ type: MessagePartTypes.Text, text: part.text })
        }
        break
      case "image":
        if (part.base64 && part.mediaType) {
          out.push({ type: MessagePartTypes.Image, base64: part.base64, mediaType: part.mediaType })
        }
        break
      case "file":
        if (part.url && part.name) {
          out.push({ type: MessagePartTypes.File, path: part.url, name: part.name, mimeType: part.mimeType })
        }
        break
      case "ui":
        // Components are user-supplied — pass them through. The SDK
        // validates the schema; the runtime treats them as opaque.
        if (part.uiId && Array.isArray(part.components)) {
          out.push({
            type: MessagePartTypes.Ui,
            uiId: part.uiId,
            components: part.components as IMessageUiPart["components"],
            ...(part.submit ? { submit: part.submit } : {}),
          })
        }
        break
      case "ui_submit":
        if (part.uiId && part.values && typeof part.values === "object") {
          out.push({
            type: MessagePartTypes.UiSubmit,
            uiId: part.uiId,
            values: part.values as IMessageUiSubmitPart["values"],
          })
        }
        break
    }
  }
  return out
}

/** Build a one-line human-readable summary of any ui_submit parts in
 *  the message, used to fill the empty `text` field when the visitor
 *  submitted a form. Example:
 *    "[form submitted] uiId=plan-pick · plan=pro · newsletter=yes"
 *  Returns "" if there are no ui_submit parts so callers can fall back
 *  to the original empty text. */
function summarizeUiSubmits(parts: MessagePart[]): string {
  const submits = parts.filter(
    (p): p is IMessageUiSubmitPart => p.type === MessagePartTypes.UiSubmit,
  )
  if (submits.length === 0) return ""
  return submits
    .map(s => {
      const pairs = Object.entries(s.values).map(([k, v]) => {
        if (typeof v === "boolean") return `${k}=${v ? "yes" : "no"}`
        if (Array.isArray(v)) return `${k}=${v.join(",")}`
        return `${k}=${String(v)}`
      })
      return `[form submitted] uiId=${s.uiId}${pairs.length ? " · " + pairs.join(" · ") : ""}`
    })
    .join("\n")
}

const ATTACHMENT_KINDS = new Set(["image", "text", "binary"])

/**
 * Validate the hub's `attachments` metadata array down to exactly the fields
 * the transcript persists. Strict on identity (id/name/mimeType/kind must be
 * usable or the entry is dropped) but lenient on size, because a missing
 * number only degrades a label while a malformed reference is unusable.
 * Exported for its spec.
 */
export function sanitizeWireAttachments(raw: unknown): IMessageAttachment[] {
  if (!Array.isArray(raw)) return []
  const out: IMessageAttachment[] = []
  for (const entry of raw) {
    const a = entry as Record<string, unknown>
    if (
      typeof a?.id !== "string" ||
      typeof a?.name !== "string" ||
      typeof a?.mimeType !== "string" ||
      typeof a?.kind !== "string" ||
      !ATTACHMENT_KINDS.has(a.kind)
    ) {
      continue
    }
    out.push({
      id: a.id,
      name: a.name,
      mimeType: a.mimeType,
      size: typeof a.size === "number" && Number.isFinite(a.size) ? a.size : 0,
      kind: a.kind as IMessageAttachment["kind"],
    })
  }
  return out
}

/** Convert runtime MessagePart[] → bridle wire parts. Mirrors the
 *  wire-to-message converter above. */
function messagePartsToWireParts(parts: MessagePart[]): WirePart[] {
  return parts.map(part => {
    switch (part.type) {
      case MessagePartTypes.Text:
        return { type: "text" as const, text: part.text }
      case MessagePartTypes.Image:
        return { type: "image" as const, base64: part.base64, mediaType: part.mediaType }
      case MessagePartTypes.File:
        return { type: "file" as const, url: part.path, name: part.name, mimeType: part.mimeType }
      case MessagePartTypes.Ui:
        return {
          type: "ui" as const,
          uiId: part.uiId,
          components: part.components,
          ...(part.submit ? { submit: part.submit } : {}),
        }
      case MessagePartTypes.UiSubmit:
        return {
          type: "ui_submit" as const,
          uiId: part.uiId,
          values: part.values,
        }
    }
  })
}

/** Callback invoked when the hub asks the agent to push its files to S3. */
export type BridleSyncHandler = () => Promise<{ pushed: number }>

/**
 * Callback invoked when the hub asks the agent to drop its local copy of a
 * session — sent after the hub archives/deletes that channel's persisted
 * transcript, so the agent's own local `.jsonl` (and in-memory session
 * cache) don't resurrect the "deleted" history on the next S3 push.
 */
export type BridleSessionClearHandler = (channel: string) => void

/**
 * The hub wrote browser state for this agent into its storage (CLEAN-243):
 * the Ranch Cookies extension's import. `path` is the file, relative to the
 * agent dir (`browser-state/<user>/<profile>.json`, CLEAN-244).
 */
export type BridleBrowserStateHandler = (path: string) => void

/**
 * Callback invoked when the hub reports that an MCP OAuth login finished
 * and the token is stored (CLEAN-75/79/80). `subject` is whose token it is
 * — the chat user's id, a share/anon client id, or the agent id for a
 * connection made on the agent's behalf.
 */
export type BridleMcpConnectedHandler = (event: {
  server: string
  serverId: string
  subject: string
}) => void

/**
 * Snapshot of an LLM round-trip for the admin debug panel. Sent over the
 * "debug" wire event; the hub only relays it to admin clients.
 */
export interface IBridleDebugPayload {
  messageId?: string
  model: string
  provider: string
  systemPrompt: string
  history: unknown[]
  response: {
    text: string
    toolCalls?: Array<{ name: string; params: unknown }>
    stopReason?: string
  }
  usage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    credentialId?: string
  }
  latencyMs: number
}

/** A burst of tool-state changes is sent as one event, this long after the first. */
const TOOL_STATE_DEBOUNCE_MS = 500

/**
 * How long the hub has to answer `messenger_message` (RANCH-128). Five
 * seconds covers this socket's 3 s reconnect; after that the message is not
 * answered, since an outage must not be free use.
 */
const MESSENGER_ANSWER_MS = 5000

/** The hub says that Ranch saved this agent's channels from a console (RANCH-128). */
export type BridleChannelsSavedHandler = () => void

/**
 * Bridle channel — agent connects TO the Bridle hub (NestJS API) as a socket.io client.
 * The hub relays messages between browser users and this agent.
 *
 * Flow:  Browser ↔ /ws/client ↔ Bridle Hub ↔ /ws/agent ↔ Agent (this)
 *
 * Auth: BRIDLE_API_KEY + BRIDLE_AGENT_ID in Socket.IO handshake.
 *
 * Wire protocol carries `parts: BridlePart[]` for rich content (text, images, files).
 */
export class BridleRepository implements IChannelGateway {
  readonly name = "bridle"

  private handler?: (msg: Message) => Promise<void>
  private syncHandler?: BridleSyncHandler
  private sessionClearHandler?: BridleSessionClearHandler
  private mcpConnectedHandler?: BridleMcpConnectedHandler
  private browserStateHandler?: BridleBrowserStateHandler
  private channelsSavedHandler?: BridleChannelsSavedHandler
  private socket: Socket | null = null
  /**
   * What the hub said it can do, in its answer to the current socket's
   * handshake (RANCH-128). A hub that said nothing promised nothing.
   */
  private hubCapabilities: string[] = []
  /** The latest tool state handed in, and the timer that sends it (CLEAN-245). */
  private toolState: unknown = null
  private toolStateTimer: ReturnType<typeof setTimeout> | null = null
  private apiUrl: string
  /**
   * Server-pushed debug flag. Updated via "debug_set" WS event from the
   * hub. Defaults to false so a fresh agent doesn't leak prompts before
   * the hub has had a chance to rehydrate the value from DB.
   */
  private debugEnabled = false

  constructor(apiUrl: string) {
    this.apiUrl = apiUrl
  }

  /**
   * Register a handler to run when the hub sends a `sync` command.
   * The handler should push the agent's local files to S3 and return the
   * number of files actually pushed.
   */
  onSync(handler: BridleSyncHandler): void {
    this.syncHandler = handler
  }

  /**
   * Register a handler to run when the hub sends a `session_clear` command
   * (channel: the visitor's clientId/sub). Wired to SessionModule.clear() so
   * the agent's local file + in-memory cache actually drop the conversation
   * the hub just archived, instead of silently keeping it and re-pushing it
   * back to S3 on the next local change.
   */
  onSessionClear(handler: BridleSessionClearHandler): void {
    this.sessionClearHandler = handler
  }

  /**
   * Register a handler to run when the hub says an MCP OAuth login landed
   * (`mcp_connected`). Wired to the MCP module so the person's client comes
   * up in this session instead of on the next boot (CLEAN-79).
   */
  onMcpConnected(handler: BridleMcpConnectedHandler): void {
    this.mcpConnectedHandler = handler
  }

  /**
   * Register a handler to run when the hub says browser state was imported
   * for this agent (`browser_state`). Wired to a pull of `browser-state/`:
   * storage is restored only at boot, so without it the agent would sign in
   * with nothing — or push a stale copy back over the import (CLEAN-243).
   */
  onBrowserState(handler: BridleBrowserStateHandler): void {
    this.browserStateHandler = handler
  }

  /**
   * Register a handler to run when the hub says channels were saved from a
   * console (`channels_saved`, RANCH-128). Wired to a pull of the channel
   * folder: a running agent otherwise learns of a replaced token or a
   * disconnect at its next start, and writes its older copy over it.
   */
  onChannelsSaved(handler: BridleChannelsSavedHandler): void {
    this.channelsSavedHandler = handler
  }

  /** Whether the hub said it answers `messenger_message` (RANCH-128). Without that it is never asked. */
  answersMessenger(): boolean {
    return this.hubCapabilities.includes("messenger_message")
  }

  /**
   * Ask the hub about a messenger message before the model is asked
   * (RANCH-128). No answer in `MESSENGER_ANSWER_MS` is a refusal, and so is
   * a socket that broke with the question on its way. A question that never
   * left is taken back, so that the hub does not count it after a reconnect.
   */
  askMessenger(question: IMessengerQuestion): Promise<IMessengerAnswer> {
    const socket = this.socket
    if (!socket) return Promise.resolve(readMessengerAnswer(undefined))
    return new Promise((resolve) => {
      socket.timeout(MESSENGER_ANSWER_MS).emit("messenger_message", question, (err: Error | null, answer: unknown) => {
        resolve(readMessengerAnswer(err ? undefined : answer))
      })
    })
  }

  async start(): Promise<void> {
    this.connect()
  }

  async stop(): Promise<void> {
    this.socket?.disconnect()
    this.socket = null
    log.info("channel stopped")
  }

  /** Resolves to the minted message id, so a `sources` event can name the bubble (CLEAN-138). */
  async send(to: string, text: string, parts?: MessagePart[]): Promise<string> {
    const wireParts = parts ? messagePartsToWireParts(parts) : (text ? [{ type: "text" as const, text }] : [])
    const messageId = randomUUID()
    this.socket?.emit("message", {
      clientId: to,
      text,
      parts: wireParts,
      messageId,
      ts: Date.now(),
    })
    return messageId
  }

  /**
   * Bare typing signal so the browser lights its thinking indicator before
   * the first LLM byte and during tool phases. Best-effort: silent no-op
   * when the socket is offline.
   */
  async sendTyping(to: string): Promise<void> {
    if (!this.socket?.connected) return
    this.socket.emit("typing", { clientId: to, ts: Date.now() })
  }

  /**
   * Publish one thinking-timeline update: a step (`active`/`done`) or, with
   * `step` omitted, the terminal turn-completion event. Callers must gate on
   * the triggering message's `capabilities` including `"thinking"` — old
   * SDKs and non-browser clients can't render these. Payload is visitor-
   * facing: humanized labels and reasoning prose only, never tool params.
   * Best-effort: silent no-op when the socket is offline.
   */
  async sendThinking(to: string, turnId: string, step?: IThinkingStep): Promise<void> {
    if (!this.socket?.connected) return
    this.socket.emit("thinking", {
      type: "thinking",
      clientId: to,
      turnId,
      ...(step ? { step } : { done: true }),
      ts: Date.now(),
    })
  }

  /**
   * Publish one bubble's validated citations (CLEAN-138): the corrected
   * text and the sources it cites, in citation order — index + 1 is the
   * number in the text. Sent once per bubble, after its `stream_end` or
   * `message`, and only when it cites something. Callers gate on the
   * triggering message's `capabilities` including `"sources"`; the hub
   * records it and relays it to the browser, an older hub ignores it.
   * Payload is reader-facing: ids, names and urls, never excerpts.
   * Best-effort: silent no-op when the socket is offline.
   */
  async sendSources(to: string, messageId: string, text: string, sources: ISource[]): Promise<void> {
    if (!this.socket?.connected) return
    this.socket.emit("sources", {
      type: "sources",
      clientId: to,
      messageId,
      text,
      sources,
      ts: Date.now(),
    })
  }

  /**
   * Best-effort debug emission. Silent no-op if the socket is offline — debug
   * traces are always disposable; we never want to block the chat path.
   */
  sendDebug(to: string, payload: IBridleDebugPayload): void {
    if (!this.socket?.connected) return
    this.socket.emit("debug", {
      type: "debug",
      clientId: to,
      ts: Date.now(),
      ...payload,
    })
  }

  /** Whether the hub has told us debug is on for this bot. */
  isDebugEnabled(): boolean {
    return this.debugEnabled
  }

  /**
   * Emit a live session-activity signal to the hub (Phase 3 realtime chat
   * index). Best-effort: silent no-op when the socket is offline — the ranch
   * S3 reconcile is the safety net.
   */
  reportActivity(activity: SessionActivity): void {
    if (!this.socket?.connected) return
    this.socket.emit("session_activity", activity)
  }

  /**
   * Tell the hub what the tool servers look like (`tool_state`, CLEAN-245):
   * a console can then say why a start takes long, or that an agent runs
   * without some of its tools. Best effort, and at most once per
   * `TOOL_STATE_DEBOUNCE_MS`: a burst of changes travels as its last state.
   * Not sent while the socket is down — the next `register` carries it.
   */
  reportToolState(state: unknown): void {
    this.toolState = state
    if (this.toolStateTimer) return
    this.toolStateTimer = setTimeout(() => {
      this.toolStateTimer = null
      this.sendToolState()
    }, TOOL_STATE_DEBOUNCE_MS)
    this.toolStateTimer.unref?.()
  }

  /**
   * Tell the hub a scheduled job did not run (`job_failed`, RANCH-105). Sent
   * even while the socket is down: socket.io keeps it for the reconnect, and
   * nothing else would ever say the job was missed.
   */
  reportJobFailure(failure: IJobFailure): void {
    this.socket?.emit("job_failed", failure)
  }

  private sendToolState(): void {
    if (this.toolState === null || !this.socket?.connected) return
    this.socket.emit("tool_state", this.toolState)
  }

  /** Every time the hub learns this agent is here, it learns its tool state too. */
  private register(): void {
    this.socket?.emit("register", {})
    this.sendToolState()
  }

  onMessage(handler: (msg: Message) => Promise<void>): void {
    this.handler = handler
  }

  async streamSend(to: string, streamer: Streamer): Promise<string | void> {
    const messageId = randomUUID()

    if (!this.socket?.connected) {
      log.warn("streamSend: socket not connected, falling back to non-streaming")
      await streamer(() => {})
      return
    }

    log.info(`stream start (clientId=${to} messageId=${messageId.slice(0, 8)})`)
    this.socket.emit("typing", { clientId: to, ts: Date.now() })

    let lastSent = ""
    let pendingText = ""
    let sending = false
    let chunksEmitted = 0

    // Hold chunk emission while accumulated text is still a prefix of the
    // silent-reply sentinel, so the browser never sees "N" / "NO_REP" before
    // we know the model is going to emit NO_REPLY.
    const flush = () => {
      if (sending || pendingText === lastSent) return
      if (isSilentReplyPrefix(pendingText)) return
      sending = true
      const toSend = pendingText
      this.socket?.emit("stream", {
        clientId: to,
        text: toSend,
        parts: [{ type: "text", text: toSend }],
        messageId,
        ts: Date.now(),
      })
      lastSent = toSend
      chunksEmitted++
      sending = false
    }

    const interval = setInterval(flush, 100)

    let finalText = ""
    // The loop says so when the same model response went on to call tools:
    // the bubble is narration between steps, not the answer, and the wire
    // carries that so clients fold it into the thinking block (CLEAN-189).
    let interim = false
    // Set only when a bubble really went out under `messageId`. The loop
    // stores it with the turn so a transcript replay can rebuild the same
    // bubbles the person watched, under the same ids (CLEAN-102).
    let emittedBubble = false
    try {
      const result = await streamer((accumulated: string) => {
        pendingText = accumulated
      })
      finalText = streamedText(result)
      interim = streamedInterim(result)
    } finally {
      clearInterval(interval)
      // Tool-only LLM iterations stream no text and return ""; emitting
      // stream_end here would create an empty bubble in the UI. Skip when
      // we never streamed anything and have nothing to finalize.
      // Silent-reply sentinel: even if chunks were never emitted (held by
      // the prefix guard), don't emit stream_end with NO_REPLY content.
      if ((chunksEmitted > 0 || finalText.length > 0) && !isSilentReply(finalText)) {
        this.socket?.emit("stream_end", {
          clientId: to,
          text: finalText,
          parts: [{ type: "text", text: finalText }],
          messageId,
          ts: Date.now(),
          ...(interim ? { interim: true } : {}),
        })
        emittedBubble = true
      }
      log.info(
        `stream end (messageId=${messageId.slice(0, 8)}, ` +
        `chunks=${chunksEmitted}, length=${finalText.length}${isSilentReply(finalText) ? ", silent" : ""})`,
      )
    }
    return emittedBubble ? messageId : undefined
  }

  private connect(): void {
    const url = this.apiUrl
    log.info(`connecting to hub at ${url}`)

    // Prefer BRIDLE_AGENT_ID; fall back to BRIDLE_BOT_ID so older
    // workflow templates / .env files keep working through the rename.
    const auth = hubHandshake(
      process.env.BRIDLE_API_KEY ?? "",
      process.env.BRIDLE_AGENT_ID ?? process.env.BRIDLE_BOT_ID ?? "",
    )
    const socket = io(url, {
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionDelay: 3000,
      reconnectionAttempts: Infinity,
      auth,
    })
    this.socket = socket
    this.hubCapabilities = []
    // What the hub says it can do, and `channels_saved`, count only on the
    // socket in use, and only if it went with the agent's own token: the
    // shared hub key alone proves no agent (RANCH-128).
    const honoured = () => this.socket === socket && !!auth.token

    this.socket.on("connect", () => {
      log.info("connected to hub")
      // A new handshake: what the last one was answered is over. It is kept
      // while the connection is down, so that an outage is not free use.
      this.hubCapabilities = []
      this.register()
    })

    // The hub's answer to the handshake (RANCH-128). A hub older than that
    // sends none, and is then asked nothing.
    this.socket.on("welcome", (data: unknown) => {
      if (!honoured()) return
      const said = (data as { capabilities?: unknown } | null)?.capabilities
      this.hubCapabilities = Array.isArray(said) ? said.filter((c): c is string => typeof c === "string") : []
      if (this.hubCapabilities.length) log.info(`the hub can: ${this.hubCapabilities.join(", ")}`)
    })

    this.socket.on("channels_saved", () => {
      if (!honoured()) return
      log.info("channels_saved from hub")
      this.channelsSavedHandler?.()
    })

    this.socket.on("disconnect", (reason) => {
      log.info(`disconnected from hub: ${reason}`)
    })

    this.socket.on("reconnect", () => {
      log.info("reconnected to hub")
      this.register()
    })

    this.socket.on("message", (data: unknown) => {
      const msg = data as Record<string, unknown>
      if (!msg?.clientId || !this.handler) return

      const wireText = (msg.text as string) ?? ""
      const wireParts = (msg.parts as WirePart[]) ?? []
      // Decode the full wire payload — text/image/file/ui/ui_submit alike.
      // `parts` overrides the legacy text/images/files extraction so the
      // ui parts survive into the agent's Message.
      const parts = wirePartsToMessageParts(wireParts)
      // Capabilities are forwarded by the hub on every message (Bridle SDK
      // ≥ v0.12.0 sets them at handshake). Drop them on the Message so any
      // onMessage handler can capability-gate `ui` parts before emitting.
      const capabilities = Array.isArray(msg.capabilities)
        ? (msg.capabilities as unknown[]).filter((c): c is string => typeof c === "string")
        : undefined

      // Integrator context from the embed's `data-prompt`. The hub forwards it
      // on every message; carry it onto the Message so the runtime can fold it
      // into the system prompt (otherwise the agent never sees it).
      const prompt = typeof msg.prompt === "string" && msg.prompt.trim()
        ? msg.prompt
        : undefined

      // When the visitor submits a form, the SDK ships an empty text + a
      // ui_submit part. Synthesize a readable summary so the LLM sees the
      // turn as a normal user message (LLMs that only get text/images
      // wouldn't otherwise know the user did anything).
      const text = wireText.trim() ? wireText : summarizeUiSubmits(parts)

      // Stored-attachment references from the hub — metadata only; the
      // bytes already arrived inside `parts` (images as base64) or stay on
      // the hub (binary). Carried onto the Message so the session transcript
      // can re-link the files on replay.
      const attachments = sanitizeWireAttachments(msg.attachments)

      // The person apart from the channel (CLEAN-80): the hub attaches the
      // console login of the socket that sent this. Owners and Admins
      // shared clientId "admin" until CLEAN-236, and a hub older than that
      // still sends them so; this is what tells them apart.
      const user = readUser(msg.user)
      const origin = readOrigin(msg.origin)
      // Who the person is to Ranch (CLEAN-232): a token the API signed, plus
      // the role and console to mention in the prompt. A console socket of
      // an API older than that sends none, and is then nobody in particular.
      const acting = readActing(msg.acting)
      // Another agent's question (CLEAN-236), and whether the sender is an
      // administrator: an Admin has their own client id now, so the id no
      // longer says. A hub older than the change sends neither.
      const handover = readHandover(msg.handover)
      const admin = msg.admin === true && !handover

      this.handler(buildMessage({
        id: (msg.messageId as string) ?? randomUUID(),
        text,
        from: msg.clientId as string,
        channel: "bridle",
        ts: Date.now(),
        parts,
        ...(capabilities ? { capabilities } : {}),
        ...(prompt ? { prompt } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(user ? { user } : {}),
        ...(origin ? { origin } : {}),
        ...(acting ? { acting } : {}),
        // Only the hub says it, of a visitor whose share link it has just
        // checked (RANCH-148).
        ...(msg.admitted === true ? { admitted: true } : {}),
        ...(admin ? { admin } : {}),
        ...(handover ? { handover } : {}),
        metadata: { clientId: msg.clientId, source: "bridle" },
      })).catch(err => log.error("handler error", err))
    })

    this.socket.on("mcp_connected", (data: unknown) => {
      const msg = data as { server?: unknown; serverId?: unknown; subject?: unknown }
      if (typeof msg?.serverId !== "string" || !msg.serverId) return
      const event = {
        server: typeof msg.server === "string" ? msg.server : msg.serverId,
        serverId: msg.serverId,
        // Hubs older than CLEAN-80 send no subject: that was the agent-wide
        // bundle, which the gateway reads under the agent's own id.
        subject:
          typeof msg.subject === "string" && msg.subject
            ? msg.subject
            : (process.env.AGENT_ID ?? process.env.BRIDLE_AGENT_ID ?? ""),
      }
      log.info(`mcp_connected from hub: server=${event.server} subject=${event.subject}`)
      this.mcpConnectedHandler?.(event)
    })

    this.socket.on("debug_set", (data: unknown) => {
      const msg = data as { enabled?: boolean }
      const next = !!msg?.enabled
      if (this.debugEnabled !== next) {
        log.info(`debug ${next ? "enabled" : "disabled"} by hub`)
      }
      this.debugEnabled = next
    })

    this.socket.on("sync", async (data: unknown) => {
      const msg = data as { requestId?: string }
      const requestId = msg?.requestId
      if (!requestId) return
      if (!this.syncHandler) {
        this.socket?.emit("sync_done", {
          requestId,
          pushed: 0,
          error: "Sync handler not registered on agent",
        })
        return
      }
      try {
        const { pushed } = await this.syncHandler()
        this.socket?.emit("sync_done", { requestId, pushed })
      } catch (err) {
        this.socket?.emit("sync_done", {
          requestId,
          pushed: 0,
          error: (err as Error)?.message ?? "Unknown sync error",
        })
      }
    })

    this.socket.on("browser_state", (data: unknown) => {
      const path = (data as { path?: unknown } | null)?.path
      if (typeof path !== "string" || !path.startsWith("browser-state/")) return
      log.info(`browser_state from hub: ${path}`)
      this.browserStateHandler?.(path)
    })

    this.socket.on("session_clear", (data: unknown) => {
      const msg = data as { channel?: string }
      const channel = msg?.channel
      if (!channel) return
      log.info(`session_clear requested by hub for channel=${channel}`)
      this.sessionClearHandler?.(channel)
    })

    this.socket.on("connect_error", (err) => {
      log.error(`connection error: ${err.message}`)
    })
  }

}

/**
 * The `user` the hub attaches to a message (CLEAN-80): `{ id, email? }`
 * for a signed-in console socket, absent otherwise. Anything malformed is
 * dropped rather than guessed — an empty id would key someone's token to
 * nobody.
 */
/**
 * The browser origin the hub attaches to a message (CLEAN-120). Only an
 * http(s) origin proper is kept — no path, no credentials — because the
 * only thing built from it is a link handed back to the person's browser.
 */
export function readOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return url.origin
  } catch {
    return undefined
  }
}

const ACTING_ROLES = ["Owner", "Admin", "User"] as const
const ACTING_SURFACES = ["app", "admin"] as const

/**
 * The `acting` the hub attaches to a message (CLEAN-232):
 * `{ token, role?, surface?, assistant? }`. Only the token is required: it is the
 * authority, and without one the sender is a guest. `role` and `surface`
 * are display-only, so each is kept when it is a value this runtime knows
 * and dropped by itself when it is not — an older console build declares
 * no surface, and its signed-in Owner must not become a guest for that.
 */
export function readActing(raw: unknown): IActing | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const o = raw as { token?: unknown; role?: unknown; surface?: unknown; assistant?: unknown }
  if (typeof o.token !== "string" || !o.token.trim()) return undefined
  const role = ACTING_ROLES.find(r => r === o.role)
  const surface = ACTING_SURFACES.find(s => s === o.surface)
  // The assistant's level (CLEAN-240), display-only like the two above: kept
  // when it is one this runtime knows, dropped by itself when it is not.
  const level = ASSISTANT_LEVELS.find(l => l === (o.assistant as { level?: unknown } | null | undefined)?.level)
  return {
    token: o.token,
    ...(role ? { role } : {}),
    ...(surface ? { surface } : {}),
    ...(level ? { assistant: { level } } : {}),
  }
}

/**
 * The `handover` the hub attaches to a colleague's question (CLEAN-236):
 * `{ token }`. Anything else is no hand-over, and the message is then an
 * ordinary visitor's, gated and answered as one.
 */
export function readHandover(raw: unknown): IHandover | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const token = (raw as { token?: unknown }).token
  if (typeof token !== "string" || !token.trim()) return undefined
  return { token }
}

/**
 * The hub's acknowledgement of `messenger_message` (RANCH-128):
 * `{ admitted: true }`, or `{ admitted: false, line, ended? }`. Only `true`
 * admits; no answer, and anything else, is a refusal. `line` is kept as it
 * came, and `ended` counts only as `true`.
 */
function readMessengerAnswer(raw: unknown): IMessengerAnswer {
  const o = (raw && typeof raw === "object" ? raw : {}) as { admitted?: unknown; line?: unknown; ended?: unknown }
  if (o.admitted === true) return { admitted: true }
  return {
    admitted: false,
    ...(typeof o.line === "string" && o.line.trim() ? { line: o.line } : {}),
    ended: o.ended === true,
  }
}

function readUser(raw: unknown): { id: string; email?: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const o = raw as { id?: unknown; email?: unknown }
  if (typeof o.id !== "string" || !o.id) return undefined
  return {
    id: o.id,
    ...(typeof o.email === "string" && o.email ? { email: o.email } : {}),
  }
}
