import type { UserRecord } from "./access.types"
import { createLogger } from "../../../setup/logger"

const log = createLogger("access")

export const LET_IN_WORDS = "You have been let in. Write your message."

/**
 * Tells a chat that it was let in, in the messenger it wrote from (RANCH-128).
 * The notice used to go out on the channel the administrator wrote on, and
 * not at all when the agent's own tool accepted the code. `fallback` is for a
 * record from before the messenger was noted. A notice that cannot be
 * delivered undoes nothing: the chat passes the door at its next message.
 */
export async function tellLetIn(
  channels: { send(channel: string, to: string, text: string): Promise<unknown> },
  user: UserRecord,
  fallback?: string,
): Promise<void> {
  const channel = user.channel ?? fallback
  if (!channel) return
  try {
    await channels.send(channel, user.userId, LET_IN_WORDS)
  } catch (err) {
    log.warn(`${user.userId} was let in and could not be told on ${channel}: ${(err as Error).message}`)
  }
}
