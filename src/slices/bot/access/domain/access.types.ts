import type { IAccessGateway } from "./access.gateway"

export type UserStatus = "active" | "pending" | "admin" | "blocked"

export type StrategyName = "open" | "public" | "allowlist" | "code" | "approval"

export interface UserRecord {
  userId: string
  status: UserStatus
  accessCode?: string
  activatedAt?: number
  createdAt: number
  metadata?: Record<string, unknown>
  /** When the code was given (RANCH-128): it works for a day. A record of 0.47.0 has none of these four. */
  codeAt?: number
  /** The messenger the chat wrote from, noted when its code was given. */
  channel?: string
  /** The chat is one person's own there, so a person Ranch signed in may confirm it. */
  private?: boolean
  /** The account that confirmed the chat as its own. A bot administrator's acceptance notes none. */
  by?: string
}

/** What the door notes of a chat when it gives it a code (RANCH-128). */
export interface IChatNote {
  channel: string
  private: boolean
}

/**
 * What the hub is told of a chat that passed the door (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §2): `open` when it
 * passed only because the rule answers everyone, `by` the account that
 * confirmed it.
 */
export interface IAdmission {
  open: boolean
  by?: string
}

export interface AccessResult {
  allowed: boolean
  reason?: string
}

export interface IAccessStrategy {
  name: string
  /** The rule answers whoever writes and keeps no record of them. */
  answersEveryone?: boolean
  check(userId: string, gateway: IAccessGateway, adminIds: string[]): AccessResult
  onNewUser?(userId: string, gateway: IAccessGateway, chat?: IChatNote): UserRecord
}

/** Persisted runtime override of the access strategy (set via /access or set_access_strategy tool). */
export interface StrategyOverride {
  name: StrategyName
  allowlist?: string[]
  accessCode?: string
}
