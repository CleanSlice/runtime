import {
  loadChannelJson,
  saveChannelJson,
  deleteChannelJson,
  channelFilePath,
} from "../../channelFiles"

// `data/channels/telegram.json` — the single file for EVERYTHING the runtime
// persists about Telegram: bot config (token, name, admins) and the registry
// of groups/channels the bot works in. Telegram's Bot API has no "list my
// chats" endpoint, so the registry is the only durable record of where the
// bot operates. It's fed by `message` and `my_chat_member` updates and read
// by the `telegram_groups` tool to resolve group chat ids.

export interface ITelegramGroupEntry {
  id: string                 // chat id, e.g. "-1001234567890" — usable with telegram_send
  type: "group" | "supergroup" | "channel"
  title?: string
  username?: string          // public @handle, when the group/channel has one
  // Bot's membership per Telegram: member | administrator | creator |
  // restricted | left | kicked. Entries are kept after the bot leaves so the
  // agent knows the group existed — check status before sending.
  status: string
  addedAt: number            // first time the bot saw this chat (unix ms)
  lastSeenAt: number         // last message or membership update seen (unix ms)
}

export interface ITelegramFile {
  botToken?: string
  botName?: string
  adminIds?: string          // comma-separated Telegram chat ids treated as admins
  // Tombstone: channel was explicitly removed. Mutually exclusive with
  // credentials — a removed-file must not fall back to TELEGRAM_* env vars
  // (the pod env keeps the old token until the next redeploy, and without
  // the tombstone a restart would resurrect the deleted channel).
  removed?: boolean
  groups?: Record<string, ITelegramGroupEntry>
  // Written by Ranch at a disconnect from a console and kept through the next
  // connect (RANCH-128): the people let in over Telegram before this time
  // are forgotten. The runtime only reads it, and its own rewrites keep it.
  forgetBefore?: unknown
}

/**
 * `forgetBefore` as a time in ms, or undefined where the file notes no
 * disconnect. Ranch writes its times as ISO strings (`savedAt`); a number is
 * ms. A value that is neither is a disconnect at a time nobody knows, so
 * everybody let in so far is before it: the door errs towards asking again.
 * That is no moment of its own ("now" would be a later one at every read),
 * so whoever applies it does so once per value written (`AccessService`).
 */
export function forgetBeforeMs(file: ITelegramFile): number | undefined {
  const raw = file.forgetBefore
  if (raw === undefined || raw === null) return undefined
  const ms = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN
  return Number.isFinite(ms) ? ms : Infinity
}

// One at a time per agent folder (RANCH-128): a read from storage writes this
// file too, and a registry save that fell into it put the agent's older copy
// back over what a console had just saved.
const turns = new Map<string, Promise<unknown>>()

/** Runs `run` once whatever was reading or writing the folder's channel files has finished. */
export function inChannelFilesTurn<T>(agentDir: string, run: () => Promise<T>): Promise<T> {
  const next = (turns.get(agentDir) ?? Promise.resolve()).then(run)
  turns.set(agentDir, next.catch(() => {}))
  return next
}

export function telegramFilePath(agentDir: string): string {
  return channelFilePath(agentDir, "telegram")
}

export async function loadTelegramFile(agentDir: string): Promise<ITelegramFile> {
  return (await loadChannelJson<ITelegramFile>(agentDir, "telegram")) ?? {}
}

export async function saveTelegramFile(agentDir: string, file: ITelegramFile): Promise<void> {
  await saveChannelJson(agentDir, "telegram", file)
}

export async function deleteTelegramFile(agentDir: string): Promise<boolean> {
  return deleteChannelJson(agentDir, "telegram")
}

/**
 * Read-modify-write: both the channel module (config) and the telegram
 * repository (groups) write to the same file — patch only your fields so
 * one writer never clobbers the other's. Two patches, or a patch and a read
 * of the folder from storage, never overlap (`inChannelFilesTurn`).
 */
export function updateTelegramFile(
  agentDir: string,
  patch: Partial<ITelegramFile>,
): Promise<ITelegramFile> {
  return inChannelFilesTurn(agentDir, async () => {
    const next = { ...(await loadTelegramFile(agentDir)), ...patch }
    await saveTelegramFile(agentDir, next)
    return next
  })
}
