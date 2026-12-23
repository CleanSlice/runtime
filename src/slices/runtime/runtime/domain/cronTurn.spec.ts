import { describe, expect, it } from "bun:test"
import type { CronJob } from "../../../agent/cron/domain/cron.types"
import type { Message } from "../../../setup/channel"
import { runCronJob, type IJobFailure } from "./cronTurn"

const job = (over: Partial<CronJob> = {}): CronJob => ({
  id: "job-1", name: "Daily topics", schedule: "0 13 * * *", message: "Suggest topics",
  to: "-100", channel: "telegram", enabled: true, ...over,
})

async function run(j: CronJob, connected: string[]) {
  const handled: Message[] = []
  const failures: IJobFailure[] = []
  await runCronJob(j, {
    isConnected: name => connected.includes(name),
    handle: async msg => { handled.push(msg) },
    reportFailure: failure => { failures.push(failure) },
  })
  return { handled, failures }
}

describe("runCronJob (RANCH-105)", () => {
  it("does not start a turn whose channel is not connected, and names the job and the channel", async () => {
    const { handled, failures } = await run(job(), ["bridle"])
    expect(handled).toEqual([])
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ jobId: "job-1", jobName: "Daily topics", channel: "telegram" })
  })

  it("runs a job whose channel is connected, marked as scheduled", async () => {
    const { handled, failures } = await run(job({ admin: true }), ["telegram"])
    expect(failures).toEqual([])
    expect(handled[0]).toMatchObject({ from: "-100", channel: "telegram", text: "Suggest topics", scheduled: true, admin: true })
  })

  it("runs a job addressed to nobody without asking for a channel", async () => {
    const { handled, failures } = await run(job({ to: undefined, channel: undefined }), [])
    expect(failures).toEqual([])
    expect(handled[0]).toMatchObject({ from: "cron", channel: "internal" })
  })
})
