import { describe, expect, test } from "bun:test"
import { RecoveryService } from "./recovery.service"
import type { IActivity } from "./activity.types"

/** What a resumed turn still knows about whose it was (RANCH-148). */
describe("RecoveryService.check", () => {
  const recover = (extra: Partial<IActivity>) =>
    new RecoveryService({
      get: () => ({ taskId: "t", label: "l", userId: "user-b", channel: "bridle", text: "hi", startedAt: Date.now(), lastStep: "started", ...extra }),
      clear: () => {}, set: () => {}, updateStep: () => {},
    }).check()

  test("hands on whether the interrupted turn was a stranger's; an older record does not say", () => {
    expect(recover({ isStranger: true })?.isStranger).toBe(true)
    expect(recover({ isStranger: false })?.isStranger).toBe(false)
    expect(recover({})?.isStranger).toBeUndefined()
  })
})
