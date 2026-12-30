import type { UserRecord, StrategyOverride } from "./access.types"

export interface IAccessGateway {
  getUser(userId: string): UserRecord | undefined
  setUser(user: UserRecord): void
  deleteUser(userId: string): void
  getAllUsers(): UserRecord[]
  getStrategyOverride(): StrategyOverride | undefined
  setStrategyOverride(override: StrategyOverride | undefined): void
  /** The value of a messenger's `forgetBefore` that was applied once and is not applied again (RANCH-128). */
  getForgetNote(channel: string): string | undefined
  setForgetNote(channel: string, written: string): void
  load(): void
  save(): void
}
