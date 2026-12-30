import { randomUUID } from "crypto"
import type { IAccessStrategy, AccessResult, IChatNote, UserRecord } from "../../../domain/access.types"
import type { IAccessGateway } from "../../../domain/access.gateway"
import { codeWaits } from "../../../domain/accessCode"

/**
 * Approval-based access: a new chat gets a code. A bot administrator accepts
 * it, or the person confirms their own private chat from a Ranch console
 * (RANCH-128).
 */
export class ApprovalRepository implements IAccessStrategy {
  name = "approval"

  constructor(private makeCode: () => string = () => randomUUID().slice(0, 6).toUpperCase()) {}

  check(userId: string, gateway: IAccessGateway, adminIds: string[]): AccessResult {
    if (adminIds.includes(userId)) return { allowed: true }
    const user = gateway.getUser(userId)
    if (!user) return { allowed: false, reason: "Not registered" }
    if (user.status === "active" || user.status === "admin") return { allowed: true }
    return { allowed: false, reason: "Pending approval" }
  }

  /**
   * The code of a chat that is not let in (RANCH-128). It keeps the one it
   * holds while that works and was given to this very kind of chat. Otherwise
   * it gets a new one, noted for the chat it is told to: the same id may
   * write from elsewhere, and a code given to one person's chat must not be
   * read out to anybody else. A waiting record of 0.47.0 has no notes, so its
   * chat's next message gets a new code too, and the old one is then nobody's
   * to accept. That is the stricter side: the old code was passed on in words
   * that named the bot owner alone, and is not made a person's own to confirm
   * after the fact.
   */
  onNewUser(userId: string, gateway: IAccessGateway, chat?: IChatNote): UserRecord {
    const existing = gateway.getUser(userId)
    if (existing && existing.status !== "pending") return existing
    const now = Date.now()
    if (
      existing && codeWaits(existing, now) &&
      existing.channel === chat?.channel && (existing.private === true) === (chat?.private === true)
    ) return existing

    // No two waiting chats hold the same code.
    const held = new Set(gateway.getAllUsers().filter(u => u.status === "pending").map(u => u.accessCode))
    let accessCode = this.makeCode()
    while (held.has(accessCode)) accessCode = this.makeCode()
    const record: UserRecord = {
      ...existing,
      userId,
      status: "pending",
      accessCode,
      codeAt: now,
      createdAt: existing?.createdAt ?? now,
      channel: chat?.channel,
      private: chat?.private,
    }
    gateway.setUser(record)
    gateway.save()
    return record
  }
}
