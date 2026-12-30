import type { IChannelGateway } from "./channel.gateway"

// ── Enums ─────────────────────────────────────────────────────

export enum MessagePartTypes {
  Text = "text",
  Image = "image",
  File = "file",
  Ui = "ui",
  UiSubmit = "ui_submit",
}

export enum MessageRoleTypes {
  User = "user",
  Assistant = "assistant",
  System = "system",
}

// ── Parts ─────────────────────────────────────────────────────

export interface IMessageTextPart {
  type: MessagePartTypes.Text
  text: string
}

export interface IMessageImagePart {
  type: MessagePartTypes.Image
  base64: string
  mediaType: string  // "image/jpeg" | "image/png" | "image/webp" | "image/gif"
}

export interface IMessageFilePart {
  type: MessagePartTypes.File
  path: string
  name: string
  mimeType?: string
}

// ── Interactive UI parts (Bridle ≥ v0.12.0) ───────────────────
// Agent → client: render an interactive form in the bubble.
// Client → agent: ship the submitted values back, scoped by uiId.
// Channels that don't render UI (Telegram, etc.) just pass these through
// unchanged — the agent should capability-gate before emitting them.

export type MessageUiOption = { value: string; label: string }

export type MessageUiComponent =
  | { type: "heading"; text: string }
  | { type: "text"; text: string }
  | {
      type: "input"
      name: string
      label?: string
      placeholder?: string
      required?: boolean
      default?: string
    }
  | {
      type: "textarea"
      name: string
      label?: string
      placeholder?: string
      required?: boolean
      default?: string
    }
  | {
      type: "radio"
      name: string
      label?: string
      required?: boolean
      default?: string
      options: MessageUiOption[]
    }
  | { type: "checkbox"; name: string; label: string; default?: boolean }
  | {
      type: "checkbox-group"
      name: string
      label?: string
      required?: boolean
      default?: string[]
      options: MessageUiOption[]
    }
  | {
      type: "select"
      name: string
      label?: string
      placeholder?: string
      required?: boolean
      default?: string
      options: MessageUiOption[]
    }

export interface IMessageUiPart {
  type: MessagePartTypes.Ui
  uiId: string
  components: MessageUiComponent[]
  submit?: { label?: string }
}

export type MessageUiValue = string | boolean | string[]

export interface IMessageUiSubmitPart {
  type: MessagePartTypes.UiSubmit
  uiId: string
  values: Record<string, MessageUiValue>
}

export type MessagePart =
  | IMessageTextPart
  | IMessageImagePart
  | IMessageFilePart
  | IMessageUiPart
  | IMessageUiSubmitPart

// ── Streaming (one bubble at a time) ──────────────────────────

/**
 * What a streamer hands back once a streamed bubble is complete. A plain
 * string is the bubble's text. The object form adds `interim`: the same model
 * response went on to call tools, so this text is narration between steps
 * ("Let me check the spec deck…"), not the answer (CLEAN-189). A channel that
 * can say so marks the bubble on the wire and the consoles fold it into the
 * thinking timeline instead of showing it as a reply.
 */
export type StreamerResult = string | { text: string; interim?: boolean }
export type Streamer = (onChunk: (text: string) => void) => Promise<StreamerResult>

export function streamedText(result: StreamerResult): string {
  return typeof result === "string" ? result : result.text
}

export function streamedInterim(result: StreamerResult): boolean {
  return typeof result !== "string" && result.interim === true
}

// ── Thinking (live reasoning steps) ───────────────────────────

/**
 * One published unit of agent work inside a live thinking timeline —
 * channel-agnostic shape emitted via `IChannelGateway.sendThinking`.
 * `active` before the work starts, `done` (same `id`) when it finishes.
 * Labels/detail are shown to end users: humanized names and reasoning
 * prose only, never raw tool params or prompts.
 */
export interface IThinkingStep {
  id: string
  label: string
  detail?: string
  state: "active" | "done"
}

// ── Message ───────────────────────────────────────────────────

/**
 * Metadata of a stored chat attachment (the hub keeps the bytes; `id`
 * addresses them via the API's download route). Persisted verbatim into the
 * session transcript so a replay can re-link a message to its files —
 * without it, an attached image exists only as inline base64 in the parts
 * and vanishes from any transcript-based view. Never carries file contents.
 */
export interface IMessageAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  kind: "image" | "text" | "binary"
}

/**
 * What the bridle hub says about the signed-in person behind a console
 * message (CLEAN-232). `token` is the acting token the API minted for this
 * message: the runtime carries it verbatim to Ranch's MCP server and nowhere
 * else, never logs it and never stores it. The token is the authority and
 * the only required part. `role` and `surface` are for the prompt only;
 * they grant nothing (the API reads the role itself) and either may be
 * absent: the console declares its surface at the handshake, and an older
 * console build declares none.
 */
export interface IActing {
  token: string
  role?: "Owner" | "Admin" | "User"
  surface?: "app" | "admin"
  /**
   * Only on a message to the installation's assistant (CLEAN-240): the level
   * this person uses it at. Wording for the turn's prompt, like `role`; what
   * the assistant may do for them is decided by Ranch from `token`.
   */
  assistant?: { level: AssistantLevel }
}

/** The levels the hub may name. `owner` is the Owner, who always has everything. */
export const ASSISTANT_LEVELS = ["owner", "basic", "standard", "full", "custom"] as const
export type AssistantLevel = (typeof ASSISTANT_LEVELS)[number]

/**
 * What the bridle hub attaches to a question another agent handed over
 * (CLEAN-236). `token` is signed by the API and says which connection the
 * question came through, the agents it passed and the person the chain was
 * started for. Like the acting token it is carried verbatim to Ranch's MCP
 * server and nowhere else, never logged and never stored. The runtime reads
 * nothing out of it: that it is present is all it needs to know.
 */
export interface IHandover {
  token: string
}

/**
 * What the hub is asked about a messenger message before the model is
 * (RANCH-128; ranch `specs/055-agent-connections/contracts/runtime.md` §2).
 */
export interface IMessengerQuestion {
  /** The messenger: `telegram`. */
  channel: string
  /** The person who wrote: in a group the member, not the group. */
  from: string
  /** The chat passed only because the agent's rule answers everyone. */
  open: boolean
  /** The account that confirmed the chat as its own, when one did. */
  by?: string
}

/**
 * The hub's answer to it. Only `admitted: true` lets the message on. A
 * refusal carries the hub's own sentence for the person, shown as received;
 * it has none where the hub gave none, or did not answer in time. `ended`:
 * the account behind the chat no longer reaches the agent.
 */
export interface IMessengerAnswer {
  admitted: boolean
  line?: string
  ended?: boolean
}

export interface Message {
  id: string
  role: MessageRoleTypes
  text: string                        // plain-text shorthand (always populated)
  parts: MessagePart[]                // rich content (source of truth)
  from: string                        // user id or channel id
  channel: string                     // "telegram" | "slack" | "web" | "internal"
  ts: number                          // unix timestamp ms
  metadata?: Record<string, unknown>
  /**
   * A cron job's prompt, not something the person at `from` wrote (RANCH-105).
   * Set by the cron wiring only and stored with the turn, so a console can
   * tell the two apart. It grants nothing.
   */
  scheduled?: true
  /**
   * What part types the originating client can render. Set by channels that
   * advertise it (Bridle SDK ≥ v0.12.0 sends `["streaming","images","files","ui"]`
   * on handshake; the hub forwards it on every message). Older clients and
   * channels without the concept (Telegram, email) leave this undefined —
   * agents should default to text when checking.
   *
   * Known values: `"streaming"`, `"images"`, `"files"`, `"ui"`, `"thinking"`,
   * `"sources"` (the client draws citations and a source list, CLEAN-138).
   */
  capabilities?: string[]
  /**
   * Integrator-supplied context attached to the embed (`data-prompt` on the
   * Bridle `<script>` tag). The hub forwards it on every message in the
   * session. Fold it into the system prompt so the agent gets page/user/
   * tenant context without code changes. Treat as untrusted — it originates
   * in the visitor's browser. Channels without the concept leave it undefined.
   */
  prompt?: string
  /**
   * Stored-attachment references for files that arrived with this message.
   * Channels that upload through the hub (bridle) set it; others leave it
   * undefined. Persisted into the session transcript alongside the text.
   */
  attachments?: IMessageAttachment[]
  /**
   * The person behind the message, apart from the channel (CLEAN-80). The
   * bridle hub attaches the console login (id = JWT sub, email for display)
   * to every message a signed-in socket sends; owners and admins share one
   * `from` ("admin") but each keeps their own id here. Absent for share and
   * anonymous visitors and on channels without the concept.
   */
  user?: { id: string; email?: string }
  /**
   * The browser origin the person is sitting in (`https://admin.example.com`),
   * recorded by the bridle hub at the handshake and forwarded on every
   * message from that socket (CLEAN-120). Lets a tool build a link back to
   * the page — an OAuth callback returning to the chat — without guessing
   * which console it was. Absent on other channels.
   */
  origin?: string
  /**
   * The acting token and what to say about the person (CLEAN-232), attached
   * by the bridle hub to every message a signed-in console socket sends.
   * Absent for share and anonymous visitors, on every other channel, and
   * from a hub older than the change.
   */
  acting?: IActing
  /**
   * Ranch let this visitor in: the hub checked their share link for this very
   * message (RANCH-148), so the access strategy is not asked. It says nothing
   * of who they are, and their turn is a guest's. Absent on every other
   * channel, and from a hub older than the change.
   */
  admitted?: boolean
  /**
   * The sender is an administrator of this agent's installation
   * (CLEAN-236): an Owner or Admin console session, as the bridle hub says.
   * Every Owner and Admin used to arrive as `from: "admin"`, which is how
   * the runtime knew; an Admin has a conversation of their own now, under
   * their own id. Set by the hub, and by the runtime itself on a scheduled
   * job an administrator addressed to their own conversation. No other
   * channel sets it, and a hub older than the change sends none.
   */
  admin?: boolean
  /**
   * Set when the message is another agent's question, not a person's
   * (CLEAN-236). Such a turn is neither an administrator's nor a visitor to
   * be let in: see `gateFor` and `actorOf`.
   */
  handover?: IHandover
}

// ── Helpers ───────────────────────────────────────────────────

export function getMessageImages(msg: Message): IMessageImagePart[] {
  return msg.parts.filter((p): p is IMessageImagePart => p.type === MessagePartTypes.Image)
}

export function getMessageFiles(msg: Message): IMessageFilePart[] {
  return msg.parts.filter((p): p is IMessageFilePart => p.type === MessagePartTypes.File)
}

export function getMessageUiParts(msg: Message): IMessageUiPart[] {
  return msg.parts.filter((p): p is IMessageUiPart => p.type === MessagePartTypes.Ui)
}

export function getMessageUiSubmits(msg: Message): IMessageUiSubmitPart[] {
  return msg.parts.filter((p): p is IMessageUiSubmitPart => p.type === MessagePartTypes.UiSubmit)
}

export function buildMessage(fields: {
  id: string
  text: string
  from: string
  channel: string
  ts: number
  role?: MessageRoleTypes
  /**
   * Pre-assembled parts (used by channels that decode the wire-format
   * themselves — e.g. bridle delivering `ui` / `ui_submit`). When set,
   * takes precedence over `text` / `images` / `files`. When unset, the
   * legacy text+images+files path is used so callers don't break.
   */
  parts?: MessagePart[]
  images?: Array<{ base64: string; mediaType: string }>
  files?: Array<{ path: string; name: string; mimeType?: string }>
  capabilities?: string[]
  /** Integrator context from the embed's `data-prompt` (see Message.prompt). */
  prompt?: string
  /** Stored-attachment references (see Message.attachments). */
  attachments?: IMessageAttachment[]
  /** The person behind the message (see Message.user). */
  user?: { id: string; email?: string }
  /** Browser origin of the sending socket (see Message.origin). */
  origin?: string
  /** The acting token and the person's role and console (see Message.acting). */
  acting?: IActing
  /** Ranch let this visitor in (see Message.admitted). */
  admitted?: boolean
  /** The sender is an administrator (see Message.admin). */
  admin?: boolean
  /** Another agent's question (see Message.handover). */
  handover?: IHandover
  /** A cron job's prompt, not a person's message (see Message.scheduled). */
  scheduled?: true
  metadata?: Record<string, unknown>
}): Message {
  let parts: MessagePart[]
  if (fields.parts) {
    parts = fields.parts
  } else {
    parts = []
    if (fields.text) {
      parts.push({ type: MessagePartTypes.Text, text: fields.text })
    }
    if (fields.images) {
      for (const img of fields.images) {
        parts.push({ type: MessagePartTypes.Image, base64: img.base64, mediaType: img.mediaType })
      }
    }
    if (fields.files) {
      for (const file of fields.files) {
        parts.push({ type: MessagePartTypes.File, path: file.path, name: file.name, mimeType: file.mimeType })
      }
    }
  }
  return {
    id: fields.id,
    role: fields.role ?? MessageRoleTypes.User,
    text: fields.text,
    parts,
    from: fields.from,
    channel: fields.channel,
    ts: fields.ts,
    ...(fields.capabilities?.length ? { capabilities: fields.capabilities } : {}),
    ...(fields.prompt ? { prompt: fields.prompt } : {}),
    ...(fields.attachments?.length ? { attachments: fields.attachments } : {}),
    ...(fields.user?.id ? { user: fields.user } : {}),
    ...(fields.origin ? { origin: fields.origin } : {}),
    ...(fields.acting?.token ? { acting: fields.acting } : {}),
    ...(fields.admitted === true ? { admitted: true } : {}),
    ...(fields.admin === true ? { admin: true } : {}),
    ...(fields.handover?.token ? { handover: fields.handover } : {}),
    ...(fields.scheduled ? { scheduled: true as const } : {}),
    metadata: fields.metadata,
  }
}

/**
 * Build a `ui` MessagePart the SDK can render as an interactive form.
 * Auto-generates `uiId` when omitted so agents don't have to roll one
 * themselves — but pass a stable string for multi-step flows where you
 * need to match the submit back to the question.
 *
 * @example
 *   await bridle.send(msg.from, "Pick a plan", [
 *     { type: MessagePartTypes.Text, text: "Pick a plan" },
 *     buildUiForm([
 *       { type: "radio", name: "plan", required: true, options: [
 *         { value: "basic", label: "Basic" },
 *         { value: "pro",   label: "Pro" },
 *       ]},
 *     ], { uiId: "plan-pick", submitLabel: "Continue" }),
 *   ])
 */
export function buildUiForm(
  components: MessageUiComponent[],
  opts: { uiId?: string; submitLabel?: string } = {},
): IMessageUiPart {
  // Native crypto.randomUUID exists on Node ≥ 14.17 and all current browsers.
  // Avoid importing node:crypto so this stays bundle-friendly.
  const uiId =
    opts.uiId ??
    (typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `ui-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`)
  return {
    type: MessagePartTypes.Ui,
    uiId,
    components,
    ...(opts.submitLabel ? { submit: { label: opts.submitLabel } } : {}),
  }
}

// ── Groups ────────────────────────────────────────────────────
// Channel-agnostic view of a group/room/channel the bot works in. Each
// channel maps its own concept onto this shape: Telegram groups/supergroups
// (from the persisted registry), Slack channels (live API query). Channels
// without the concept (bridle) report none.

export interface IChannelGroup {
  id: string          // conversation id usable for sending (telegram chat_id, slack channel id)
  name?: string       // group title / channel name
  username?: string   // public handle when the platform has one (telegram @username)
  type?: string       // platform-specific: "supergroup" | "channel" | "public_channel" | ...
  status?: string     // bot's membership when the platform reports it (telegram: member | left | ...)
  lastSeenAt?: number // unix ms of last observed activity, when tracked
}

// ── Channel Config ────────────────────────────────────────────

export type ChannelConfig =
  | { type: "telegram"; token: string }
  | { type: "slack"; botToken: string; appToken: string }
  | { type: "bridle"; apiUrl: string }
  | { type: "mock"; instance: IChannelGateway }
