import type { IAccessGateway } from "./access.gateway"
import type { IAccessStrategy, IAdmission, IChatNote, StrategyOverride, UserRecord } from "./access.types"
import { codeIn, codeWaits } from "./accessCode"
import { createLogger } from "../../../setup/logger"

export type StrategyBuilder = (override: StrategyOverride) => IAccessStrategy

const log = createLogger("access")

/**
 * Guessing (RANCH-128): after five six-character messages from one sender in
 * ten minutes that equalled no code, that sender's are not looked up until
 * the ten minutes are over. A mistyped code is one or two tries.
 */
const MISS_LIMIT = 5
const MISS_WINDOW_MS = 10 * 60_000

export class AccessService {
  /** Kept in memory: a restart starts the count again. */
  private misses = new Map<string, { since: number; count: number }>()

  constructor(
    private gateway: IAccessGateway,
    private strategy: IAccessStrategy,
    private adminIds: string[],
    private rebuildStrategy?: StrategyBuilder,
  ) {
    // Ensure admins always exist
    for (const id of adminIds) {
      if (!this.gateway.getUser(id)) {
        this.gateway.setUser({
          userId: id,
          status: "admin",
          createdAt: Date.now(),
        })
        this.gateway.save()
      }
    }
  }

  isAdmin(userId: string): boolean {
    return this.adminIds.includes(userId)
  }

  isAllowed(userId: string): boolean {
    this.gateway.load()
    this.syncStrategyFromDisk()
    return this.strategy.check(userId, this.gateway, this.adminIds).allowed
  }

  /** `chat` is where the chat wrote from, noted with the code it is given (RANCH-128). */
  registerPending(userId: string, chat?: IChatNote): UserRecord {
    this.gateway.load()
    this.syncStrategyFromDisk()
    if (this.strategy.onNewUser) {
      return this.strategy.onNewUser(userId, this.gateway, chat)
    }
    const existing = this.gateway.getUser(userId)
    if (existing) return existing
    const record: UserRecord = {
      userId,
      status: "pending",
      createdAt: Date.now(),
    }
    this.gateway.setUser(record)
    this.gateway.save()
    return record
  }

  getUser(userId: string): UserRecord | undefined {
    return this.gateway.getUser(userId)
  }

  /**
   * A bot administrator accepts a waiting chat's code, whatever chat it was
   * given to. Returns the chat let in, or undefined. The record keeps the
   * messenger and the time and no account (RANCH-128): nobody's reach in
   * Ranch decides about the people an administrator let in.
   */
  approve(code: string): UserRecord | undefined {
    this.gateway.load()
    const now = Date.now()
    const user = this.gateway.getAllUsers().find(u => u.accessCode === code && codeWaits(u, now))
    if (!user) return undefined
    user.status = "active"
    user.activatedAt = now
    delete user.by
    this.gateway.setUser(user)
    this.gateway.save()
    return user
  }

  /**
   * A person Ranch signed in confirms their own chat (RANCH-128; ranch
   * `specs/055-agent-connections/contracts/runtime.md` §3). `text` is their
   * whole message and `account` the account behind its acting token; the
   * caller answers for both. Only a code given to one person's own chat on a
   * messenger is theirs: a group's, an embed visitor's and one from before
   * chats were noted stay a bot administrator's. Undefined means "an
   * ordinary message", never "a wrong code": nothing is swallowed.
   */
  confirmOwn(text: string, account: string): UserRecord | undefined {
    const code = codeIn(text)
    if (!code) return undefined
    const now = Date.now()
    for (const [who, m] of this.misses) if (now - m.since >= MISS_WINDOW_MS) this.misses.delete(who)
    const missed = this.misses.get(account)
    if (missed && missed.count >= MISS_LIMIT) return undefined

    this.gateway.load()
    const user = this.gateway.getAllUsers().find(u => u.accessCode === code && codeWaits(u, now))
    if (!user || !user.channel || user.private !== true || user.codeAt === undefined) {
      if (missed) missed.count++
      else this.misses.set(account, { since: now, count: 1 })
      return undefined
    }
    // One chat per account and messenger: the one confirmed earlier is taken
    // out, and its next message gets a code.
    for (const other of this.gateway.getAllUsers()) {
      if (other.by === account && other.channel === user.channel && other.userId !== user.userId) {
        this.gateway.deleteUser(other.userId)
      }
    }
    user.status = "active"
    user.activatedAt = now
    user.by = account
    this.gateway.setUser(user)
    this.gateway.save()
    return user
  }

  /** Forgets that a chat was let in: its next message gets a code, like a newcomer's. */
  forget(userId: string): boolean {
    this.gateway.load()
    if (this.gateway.getUser(userId)?.status !== "active") return false
    this.gateway.deleteUser(userId)
    this.gateway.save()
    return true
  }

  /**
   * Drops the people whose record notes `channel` and who were let in before
   * `before` (a disconnect of that messenger). People with no note stay, and
   * so does a chat that still waits. Returns how many were dropped.
   *
   * `written` is the time as the channel file holds it. A past time takes
   * the same people however often it is applied. A time still to come, which
   * is also how a value that is no time is read, would take everybody let in
   * since at every start and every save: it is applied once, and the store
   * notes the value so that it is not applied again. A value that is no time
   * and is written unchanged at the next disconnect is therefore not seen as
   * a new one; Ranch writes a time, which never repeats.
   */
  forgetBefore(channel: string, before: number, written?: string): number {
    this.gateway.load()
    if (written !== undefined && this.gateway.getForgetNote(channel) === written) return 0
    const once = written !== undefined && before > Date.now()
    const gone = this.gateway.getAllUsers().filter(
      u => u.status === "active" && u.channel === channel && (u.activatedAt ?? 0) < before,
    )
    if (gone.length === 0 && !once) return 0
    for (const u of gone) this.gateway.deleteUser(u.userId)
    if (once) this.gateway.setForgetNote(channel, written)
    this.gateway.save()
    return gone.length
  }

  /**
   * What the hub is told of a chat that passed the door. A chat somebody let
   * in did not pass because the rule answers everyone, whatever the rule is
   * now, so it is not counted as a stranger.
   */
  admission(userId: string): IAdmission {
    this.gateway.load()
    this.syncStrategyFromDisk()
    const user = this.gateway.getUser(userId)
    const letIn = user?.status === "active" || user?.status === "admin"
    return {
      open: this.strategy.answersEveryone === true && !letIn,
      ...(letIn && user?.by ? { by: user.by } : {}),
    }
  }

  stats(): { total: number; active: number; pending: number } {
    const users = this.gateway.getAllUsers()
    return {
      total: users.length,
      active: users.filter(u => u.status === "active" || u.status === "admin").length,
      pending: users.filter(u => u.status === "pending").length,
    }
  }

  getStrategyName(): string {
    return this.strategy.name
  }

  /** Replace the active strategy and persist it as a runtime override. */
  setStrategy(impl: IAccessStrategy, override: StrategyOverride): void {
    this.strategy = impl
    this.gateway.setStrategyOverride(override)
    this.gateway.save()
  }

  /** Re-read the persisted override and swap the in-memory strategy if it drifted. */
  reload(): void {
    this.gateway.load()
    this.syncStrategyFromDisk()
  }

  /**
   * If the persisted override disagrees with the current in-memory strategy,
   * rebuild it. Covers S3 restore at boot, auto-sync at runtime, and manual
   * edits to access.json — without requiring a process restart.
   */
  private syncStrategyFromDisk(): void {
    if (!this.rebuildStrategy) return
    const override = this.gateway.getStrategyOverride()
    if (!override || override.name === this.strategy.name) return
    this.strategy = this.rebuildStrategy(override)
    log.info(`strategy reloaded from disk → "${override.name}"`)
  }
}
