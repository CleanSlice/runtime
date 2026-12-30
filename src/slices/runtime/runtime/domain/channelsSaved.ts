import type { AccessModule } from "../../../bot/access/access.module"
import type { ChannelModule } from "../../../setup/channel/channel.module"
import { createLogger } from "../../../setup/logger"

const log = createLogger("access")

export interface IChannelsSavedDeps {
  channel: Pick<ChannelModule, "rereadSaved" | "forgetBefore">
  access: Pick<AccessModule, "forgetBefore">
}

/**
 * A disconnect from a console forgets the people let in over that messenger
 * (RANCH-128; ranch `specs/055-agent-connections/contracts/runtime.md` §5).
 * Ranch notes the time in the channel file and keeps it through the next
 * connect, because a bot may be disconnected and connected again with no
 * restart in between. A record that notes no messenger, as every one 0.47.0
 * wrote, stays: nobody knows where those people came from.
 */
export async function forgetDisconnected(deps: {
  channel: Pick<ChannelModule, "forgetBefore">
  access: Pick<AccessModule, "forgetBefore">
}): Promise<void> {
  for (const { channel, before, written } of await deps.channel.forgetBefore()) {
    const gone = deps.access.forgetBefore(channel, before, written)
    if (gone > 0) log.info(`${channel} was disconnected from a console: ${gone} chat(s) let in before that are forgotten`)
  }
}

/**
 * The channels start, and before any of them delivers a message the people
 * a disconnect from a console forgot are dropped, so that none of them is
 * answered once more. A store that cannot be read or written does not keep
 * the agent from starting: with the same store and no disconnect noted it
 * starts, and a console that cannot reach its agent is the worse outage.
 */
export async function startChannels(deps: {
  channel: Pick<ChannelModule, "forgetBefore" | "start">
  access: Pick<AccessModule, "forgetBefore">
}): Promise<void> {
  try {
    await forgetDisconnected(deps)
  } catch (err) {
    log.warn(`the people a disconnect forgot could not be dropped at start — ${(err as Error).message}`)
  }
  await deps.channel.start()
}

/**
 * The hub said channels were saved from a console (`channels_saved`, §6):
 * the channel folder is read again from storage, and what it holds is taken,
 * a replaced token, a removed bot and the people a disconnect forgets. Where
 * the read broke half way, what did arrive is still taken, and the failure
 * is the caller's to report.
 */
export async function takeSavedChannels(deps: IChannelsSavedDeps, pull?: () => Promise<void>): Promise<void> {
  try {
    await deps.channel.rereadSaved(pull)
  } finally {
    await forgetDisconnected(deps)
  }
}

/**
 * What the hub's `channels_saved` runs. Storage is restored only at boot, so
 * the folder is pulled now: otherwise the agent keeps a replaced token or a
 * disconnected bot until its restart, and pushes its older copy of the file
 * back over the save. Nobody waits for this, so a failure is only logged.
 */
export async function channelsWereSaved(
  deps: IChannelsSavedDeps,
  storage?: { pull(subdir: string): Promise<void> },
): Promise<void> {
  try {
    await takeSavedChannels(deps, storage && (() => storage.pull("data/channels")))
  } catch (err) {
    log.warn(`channels were saved, and could not be read again — ${(err as Error).message}`)
  }
}
