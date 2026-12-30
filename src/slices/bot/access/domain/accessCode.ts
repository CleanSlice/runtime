import type { UserRecord } from "./access.types"

/**
 * A code works for a day from when it was given (RANCH-128): long enough to
 * get from a phone to a computer, not long enough to lie about.
 */
export const CODE_LIFE_MS = 24 * 60 * 60_000

/** What a code looks like: six characters of the alphabet codes are made of. */
const CODE_SHAPE = /^[0-9A-F]{6}$/

/**
 * Whether somebody still waits with the record's code. A record of 0.47.0
 * notes no time: its code waits as it did, for a bot administrator.
 */
export function codeWaits(user: UserRecord, now: number): boolean {
  return user.status === "pending" && !!user.accessCode && (user.codeAt === undefined || now - user.codeAt < CODE_LIFE_MS)
}

/** The code a whole message is, trimmed and upper-cased, where it has a code's shape. */
export function codeIn(text: string): string | undefined {
  const code = text.trim().toUpperCase()
  return CODE_SHAPE.test(code) ? code : undefined
}

/**
 * The start of a message as a log line shows it, and nothing of a text that
 * has a code's shape (RANCH-128). A person sends their code as a message now,
 * and one that was not taken may wait for a day yet; the log is read by more
 * people than the door lets in.
 */
export function textForLog(text: string, max: number): string {
  return codeIn(text) ? "(a code)" : text.slice(0, max)
}
