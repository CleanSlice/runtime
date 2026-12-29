import type { MemoryEntry, MemoryLimits, MemoryReviewConfig } from "./domain/memory.types"
import type { Event } from "../../setup/event"
import type { LlmModule } from "../../setup/llm/llm.module"
import type { SessionModule } from "../session/session.module"
import type { InstinctModule } from "../instinct/instinct.module"
import { DEFAULT_MEMORY_LIMITS, DEFAULT_MEMORY_REVIEW } from "./domain/memory.types"
import { MemoryService, type MemoryServiceOptions } from "./domain/memory.service"
import { MemoryGateway } from "./data/memory.gateway"

export class MemoryModule {
  private service: MemoryService

  constructor(
    private agentDir: string,
    limits: MemoryLimits = DEFAULT_MEMORY_LIMITS,
    review: MemoryReviewConfig = DEFAULT_MEMORY_REVIEW,
    instincts?: InstinctModule,
    opts?: MemoryServiceOptions,
  ) {
    this.service = new MemoryService(new MemoryGateway(agentDir, limits), review, instincts, opts)
  }

  async load(): Promise<void> {
    await this.service.load(this.agentDir)
  }

  search(query: string): MemoryEntry[] {
    return this.service.search(query)
  }

  insert(entry: MemoryEntry): void {
    this.service.insert(entry)
  }

  appendDaily(text: string): void {
    this.service.appendDaily(text)
  }

  readRecentDaily(): string | undefined {
    return this.service.readRecentDaily()
  }

  ensureAdminInMemory(adminIds: string[]): void {
    this.service.ensureAdminInMemory(adminIds)
  }

  flushAndCompact(sessionId: string, history: Event[], llm: LlmModule, session: SessionModule, compactionThreshold: number, compactionBytesThreshold: number, inFlight = false, keepNotes = true): void {
    this.service.flushAndCompact(sessionId, history, llm, session, compactionThreshold, compactionBytesThreshold, inFlight, keepNotes)
  }

  reviewMemory(sessionId: string, llm: LlmModule, session: SessionModule, opts?: { isAdmin?: boolean; isStranger?: boolean }): void {
    this.service.reviewMemory(sessionId, llm, session, opts)
  }

  flushReview(sessionId: string, llm: LlmModule, session: SessionModule): Promise<void> {
    return this.service.flushReview(sessionId, llm, session)
  }

  flushAllPendingReviews(llm: LlmModule, session: SessionModule): Promise<void> {
    return this.service.flushAllPendingReviews(llm, session)
  }
}
