import { AccessService } from "./domain/access.service"
import { AccessGateway } from "./data/access.gateway"
import type { IAccessStrategy, IAdmission, IChatNote, StrategyName, StrategyOverride, UserRecord } from "./domain/access.types"
import { ApprovalRepository } from "./data/repositories/approval/approval.repository"
import { OpenRepository } from "./data/repositories/open/open.repository"
import { PublicRepository } from "./data/repositories/public/public.repository"
import { AllowlistRepository } from "./data/repositories/allowlist/allowlist.repository"
import { CodeRepository } from "./data/repositories/code/code.repository"

export interface IStrategyConfig {
  accessStrategy?: StrategyName
  allowlist?: string[]
  accessCode?: string
}

export class AccessModule {
  private gateway: AccessGateway
  private service: AccessService

  constructor(agentDir: string, adminIds: string[] = [], strategy: IAccessStrategy) {
    this.gateway = new AccessGateway(agentDir)
    const rebuild = (ov: StrategyOverride) => AccessModule.buildStrategy({
      accessStrategy: ov.name,
      allowlist: ov.allowlist,
      accessCode: ov.accessCode,
    })
    this.service = new AccessService(this.gateway, strategy, adminIds, rebuild)
  }

  /** Factory: create AccessModule from config. Persisted runtime override (if any) takes precedence. */
  static create(agentDir: string, adminIds: string[], config: IStrategyConfig): AccessModule {
    const probe = new AccessGateway(agentDir)
    const override = probe.getStrategyOverride()
    const effective: IStrategyConfig = override
      ? { accessStrategy: override.name, allowlist: override.allowlist, accessCode: override.accessCode }
      : config
    return new AccessModule(agentDir, adminIds, AccessModule.buildStrategy(effective))
  }

  /** Re-sync the in-memory strategy with access.json on disk. Call after external writes (S3 restore, auto-sync). */
  reload(): void {
    this.service.reload()
  }

  private static buildStrategy(config: IStrategyConfig): IAccessStrategy {
    const name: StrategyName = config.accessStrategy ?? "approval"
    switch (name) {
      case "open":
        return new OpenRepository()
      case "public":
        return new PublicRepository()
      case "allowlist":
        return new AllowlistRepository(config.allowlist ?? [])
      case "code":
        return new CodeRepository(config.accessCode ?? "")
      case "approval":
      default:
        return new ApprovalRepository()
    }
  }

  isAdmin(userId: string): boolean {
    return this.service.isAdmin(userId)
  }

  isAllowed(userId: string): boolean {
    return this.service.isAllowed(userId)
  }

  /** The record of a chat the door refused, with its code under a rule that gives one. */
  registerPending(userId: string, chat?: IChatNote): UserRecord {
    return this.service.registerPending(userId, chat)
  }

  getUser(userId: string): UserRecord | undefined {
    return this.service.getUser(userId)
  }

  /** A bot administrator accepts a waiting chat's code. */
  approve(code: string): UserRecord | undefined {
    return this.service.approve(code)
  }

  /** A person Ranch signed in confirms their own chat: their whole message, and their account (RANCH-128). */
  confirmOwn(text: string, account: string): UserRecord | undefined {
    return this.service.confirmOwn(text, account)
  }

  /** Forgets that a chat was let in: its next message gets a code. */
  forget(userId: string): boolean {
    return this.service.forget(userId)
  }

  /**
   * Drops the people let in over a messenger before a time; people with no
   * note of a messenger stay. `written` is the time as the channel file holds
   * it: one that is not a past time is applied once.
   */
  forgetBefore(channel: string, before: number, written?: string): number {
    return this.service.forgetBefore(channel, before, written)
  }

  /** What the hub is told of a chat that passed the door. */
  admission(userId: string): IAdmission {
    return this.service.admission(userId)
  }

  stats() {
    return this.service.stats()
  }

  getStrategyName(): string {
    return this.service.getStrategyName()
  }

  /** Switch the active strategy at runtime. Persisted to data/access.json. */
  setStrategy(name: StrategyName, options?: { allowlist?: string[]; accessCode?: string }): void {
    const override: StrategyOverride = { name, allowlist: options?.allowlist, accessCode: options?.accessCode }
    const impl = AccessModule.buildStrategy({
      accessStrategy: name,
      allowlist: options?.allowlist,
      accessCode: options?.accessCode,
    })
    this.service.setStrategy(impl, override)
  }
}
