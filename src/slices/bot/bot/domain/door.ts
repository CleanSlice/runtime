/**
 * What the door says to a chat it does not let in (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §7), and what kind of
 * chat that is. A person signed in to Ranch may confirm a code given to
 * their own private chat on a messenger; a group's, and any other, is the
 * bot administrator's to accept. So each is told where its code is taken.
 */
export type ChatKinds = "private" | "group"

/**
 * The kind of chat, where the channel says it. Only Telegram does: `from` is
 * the chat there, a person's own or a group. Anything else is neither, and
 * its code stays an administrator's.
 */
export function chatKindOf(msg: { channel: string; metadata?: Record<string, unknown> }): ChatKinds | undefined {
  if (msg.channel !== "telegram") return undefined
  if (msg.metadata?.isGroup === true || msg.metadata?.channel === "group") return "group"
  return msg.metadata?.channel === "dm" ? "private" : undefined
}

/**
 * What a person is told when the hub was asked about their message and did
 * not answer in time (RANCH-128; the contract's §2). A refusal the hub did
 * answer with is told in the hub's own sentence.
 */
export const HUB_SILENT_WORDS = "This agent cannot answer right now. Try again in a minute."

/**
 * Who wrote, as the hub is told it: the person, whom Ranch counts. On
 * Telegram `from` is the chat, so in a group the member is read from what
 * the channel noted beside it; anywhere else `from` is all there is.
 */
export function writerOf(msg: { from: string; channel: string; metadata?: Record<string, unknown> }): string {
  const member = msg.channel === "telegram" ? msg.metadata?.fromUserId : undefined
  return typeof member === "number" || (typeof member === "string" && member !== "") ? String(member) : msg.from
}

/** `code` is absent under a rule that gives none (an allowlist), and for somebody who was blocked. */
export function refusalWords(code: string | undefined, kind: ChatKinds | undefined): string {
  if (!code) return "This bot answers only people it has let in."
  if (kind === "group") {
    return `This bot answers only chats it has let in. A group is let in by the bot's administrator. Code: ${code}`
  }
  if (kind === "private") {
    return `This bot answers only people it has let in. Your code: ${code}. If you use this agent in Ranch, send the code to it in its chat there. If not, give it to the bot's administrator.`
  }
  return `This bot answers only people it has let in. Your code: ${code}. Give it to the bot's administrator.`
}
