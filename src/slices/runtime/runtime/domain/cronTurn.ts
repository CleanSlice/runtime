import type { CronJob } from "../../../agent/cron/domain/cron.types"
import { buildMessage, MessageRoleTypes, type Message } from "../../../setup/channel"
import { randomUUID } from "crypto"

/** What the hub is told about a job that did not run (`job_failed`, RANCH-105). */
export interface IJobFailure {
  jobId: string
  jobName: string
  /** The channel the job is addressed to and that is not connected. */
  channel: string
  ts: number
}

export interface ICronTurnDeps {
  isConnected: (channel: string) => boolean
  handle: (msg: Message) => Promise<void>
  reportFailure: (failure: IJobFailure) => void
}

/**
 * Run one cron job, or say why it cannot run.
 *
 * A job outlives the channel it is addressed to: the channel is disconnected
 * and `cron.json` still names it. Such a turn used to start, fail inside the
 * model call as an "LLM error" without the model being asked, and fail again
 * telling the same missing channel about it, every day and unnoticed.
 */
export async function runCronJob(job: CronJob, deps: ICronTurnDeps): Promise<void> {
  const channel = job.channel ?? "internal"
  if (channel !== "internal" && !deps.isConnected(channel)) {
    deps.reportFailure({ jobId: job.id, jobName: job.name, channel, ts: Date.now() })
    return
  }
  await deps.handle(buildMessage({
    id: randomUUID(), text: job.message,
    from: job.to ?? "cron", channel,
    ts: Date.now(), role: MessageRoleTypes.System,
    scheduled: true,
    // An administrator's own job, addressed to their own conversation.
    ...(job.admin === true && job.to ? { admin: true } : {}),
  }))
}
