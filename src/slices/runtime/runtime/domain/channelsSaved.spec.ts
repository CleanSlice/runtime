import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { channelsWereSaved, forgetDisconnected, startChannels, takeSavedChannels } from "./channelsSaved"
import { AccessModule } from "../../../bot/access/access.module"
import { S3SyncService } from "../../../bot/sync/s3-sync.service"
import { ChannelModule } from "../../../setup/channel/channel.module"
import { saveChannelJson } from "../../../setup/channel/data/channelFiles"

/**
 * A disconnect forgets the people let in over that messenger, at start and
 * when the hub says channels were saved (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §5 and §6). The real
 * access module and the real channel module, on a folder of their own.
 */

const T = Date.parse("2026-12-30T09:00:00.000Z")
const MIN = 60_000

// Reading the channel files mirrors them into the environment: isolate it.
const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_NAME", "TELEGRAM_BOT_ADMIN_IDS", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "BRIDLE_URL"] as const
let env: Record<string, string | undefined>
const realFetch = globalThis.fetch
const modules: ChannelModule[] = []

beforeEach(() => {
  env = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  // A Telegram bot that starts asks Telegram: nothing here may leave the machine.
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false }))) as unknown as typeof fetch
  // An hour after `T`: a time still to come is read differently from a past one.
  setSystemTime(new Date(T + 60 * MIN))
})

afterEach(async () => {
  setSystemTime()
  for (const module of modules.splice(0)) await module.stop()
  globalThis.fetch = realFetch
  for (const k of ENV_KEYS) {
    if (env[k] === undefined) delete process.env[k]
    else process.env[k] = env[k]
  }
})

/** Who is in the store: people let in before and after `T`, with and without a note of their messenger. */
const store = () => ({
  users: {
    // Written by Ranch: the agent's creator, under their console id.
    "user-a": { userId: "user-a", status: "active", createdAt: 1, activatedAt: 1 },
    // Let in by 0.47.0: no note of a messenger.
    "700": { userId: "700", status: "active", accessCode: "0A0A0A", createdAt: 1, activatedAt: T - 60 * MIN },
    "701": { userId: "701", status: "active", accessCode: "1B1B1B", createdAt: 1, activatedAt: T - MIN, channel: "telegram", private: true, by: "user-b" },
    "702": { userId: "702", status: "active", accessCode: "2C2C2C", createdAt: 1, activatedAt: T - MIN, channel: "telegram", private: false },
    "703": { userId: "703", status: "active", accessCode: "3D3D3D", createdAt: 1, activatedAt: T + MIN, channel: "telegram", private: true },
    "U704": { userId: "U704", status: "active", accessCode: "4E4E4E", createdAt: 1, activatedAt: T - MIN, channel: "slack", private: false },
    "705": { userId: "705", status: "pending", accessCode: "5F5F5F", createdAt: 1, codeAt: T - MIN, channel: "telegram", private: true },
    "42": { userId: "42", status: "admin", createdAt: 1, channel: "telegram" },
  },
  strategyOverride: { name: "approval" },
  writtenBy: "ranch",
})

function stand() {
  const dir = mkdtempSync(join(tmpdir(), "channels-saved-"))
  mkdirSync(join(dir, "data"), { recursive: true })
  const path = join(dir, "data", "access.json")
  writeFileSync(path, JSON.stringify(store(), null, 2))
  const access = AccessModule.create(dir, ["42"], {})
  const channel = new ChannelModule([], dir)
  modules.push(channel)
  return { dir, access, channel, file: () => JSON.parse(readFileSync(path, "utf-8")) }
}

describe("forgetDisconnected — at start", () => {
  test("drops only the people noted for that messenger who were let in before the time", async () => {
    const { dir, access, channel, file } = stand()
    await saveChannelJson(dir, "telegram", { removed: true, savedAt: "2026-12-30T09:00:00.000Z", forgetBefore: "2026-12-30T09:00:00.000Z" })

    await forgetDisconnected({ channel, access })

    const { "701": _person, "702": _group, ...rest } = store().users
    expect(file()).toEqual({ ...store(), users: rest })
    expect(access.isAllowed("701")).toBe(false)
    expect(access.isAllowed("700")).toBe(true)
    expect(access.isAllowed("703")).toBe(true)
  })

  test("a bot connected again keeps the time: the people let in since stay, at this start and the next", async () => {
    const { dir, access, channel, file } = stand()
    await saveChannelJson(dir, "telegram", { botToken: "222:new", forgetBefore: T })

    await forgetDisconnected({ channel, access })
    const once = file()
    await forgetDisconnected({ channel, access })

    expect(file()).toEqual(once)
    expect(Object.keys(once.users)).toEqual(["42", "700", "703", "705", "user-a", "U704"])
  })

  test("a channel file with no such time, as Ranch v0.3.236 writes it, drops nobody and writes nothing", async () => {
    const { dir, access, channel, file } = stand()
    await saveChannelJson(dir, "telegram", { botToken: "111:abc", adminIds: "42", savedAt: "2026-12-29T10:00:00.000Z" })

    await forgetDisconnected({ channel, access })

    expect(file()).toEqual(store())
  })

  test("no channel file at all drops nobody", async () => {
    const { access, channel, file } = stand()

    await forgetDisconnected({ channel, access })

    expect(file()).toEqual(store())
  })

  test("a time still to come, or a value that is no time, forgets once: whoever is let in afterwards stays at the next start and after the next save", async () => {
    for (const forgetBefore of ["not a time", true, new Date(T + 7 * 24 * 60 * MIN).toISOString()]) {
      const { dir, access, channel } = stand()
      await saveChannelJson(dir, "telegram", { botToken: "222:new", forgetBefore })

      await forgetDisconnected({ channel, access })
      // Nobody knows when the disconnect was: everybody let in over Telegram so far is before it.
      expect(["701", "702", "703"].map((id) => access.isAllowed(id))).toEqual([false, false, false])
      expect(access.isAllowed("700")).toBe(true)
      expect(access.isAllowed("U704")).toBe(true)
      access.approve(access.registerPending("706", { channel: "telegram", private: true }).accessCode!)

      // The next start is another process on the same folder, with nothing kept in memory.
      const next = { channel: new ChannelModule([], dir), access: AccessModule.create(dir, ["42"], {}) }
      modules.push(next.channel)
      await forgetDisconnected(next)
      await takeSavedChannels(next)

      expect(next.access.isAllowed("706")).toBe(true)
    }
  })
})

describe("startChannels — the channels start", () => {
  test("the people a disconnect forgot are dropped before any channel delivers a message", async () => {
    const { dir, access, channel } = stand()
    await saveChannelJson(dir, "telegram", { botToken: "222:new", forgetBefore: T })
    const seen: string[] = []

    await startChannels({
      channel: {
        forgetBefore: () => channel.forgetBefore(),
        start: async () => { seen.push(`started with 701 ${access.isAllowed("701") ? "let in" : "forgotten"}`) },
      },
      access,
    })

    expect(seen).toEqual(["started with 701 forgotten"])
  })

  test("a store the forgetting cannot read does not keep the channels from starting", async () => {
    const { dir, channel } = stand()
    // Valid, and without the people: it starts and answers when no disconnect is noted.
    writeFileSync(join(dir, "data", "access.json"), JSON.stringify({ strategyOverride: { name: "public" } }))
    const access = AccessModule.create(dir, [], {})
    await saveChannelJson(dir, "telegram", { removed: true, forgetBefore: T })
    expect(() => access.forgetBefore("telegram", T)).toThrow()
    let started = 0

    await startChannels({ channel: { forgetBefore: () => channel.forgetBefore(), start: async () => { started++ } }, access })

    expect(started).toBe(1)
    expect(access.isAllowed("a-stranger")).toBe(true)
  })
})

describe("takeSavedChannels — the hub said channels were saved", () => {
  test("a disconnect: the folder is read again, the bot is stopped and the people let in over it are forgotten", async () => {
    const { dir, access, channel, file } = stand()
    await saveChannelJson(dir, "telegram", { botToken: "111:old" })
    await channel.reconcileFromDisk()
    await channel.start()
    expect(channel.isConnected("telegram")).toBe(true)

    // Storage holds what the console saved; the pull brings it.
    await takeSavedChannels({ channel, access }, () =>
      saveChannelJson(dir, "telegram", { removed: true, forgetBefore: new Date(T + 5 * MIN).toISOString() }),
    )

    expect(channel.isConnected("telegram")).toBe(false)
    expect(Object.keys(file().users)).toEqual(["42", "700", "705", "user-a", "U704"])
  })

  test("a save that notes no disconnect forgets nobody", async () => {
    const { dir, access, channel, file } = stand()

    await takeSavedChannels({ channel, access }, () => saveChannelJson(dir, "telegram", { botToken: "222:new" }))

    expect(channel.isConnected("telegram")).toBe(true)
    expect(file()).toEqual(store())
  })

  test("a folder that could not be read again changes nothing, and says so", async () => {
    const { dir, access, channel, file } = stand()
    await saveChannelJson(dir, "telegram", { botToken: "111:old", forgetBefore: T })
    // What the folder noted before was taken at start.
    await forgetDisconnected({ channel, access })
    const before = file()

    await expect(takeSavedChannels({ channel, access }, () => Promise.reject(new Error("storage is away")))).rejects.toThrow("storage is away")

    expect(file()).toEqual(before)
  })

  test("a read that broke half way: the disconnect that did arrive is taken, the bot is stopped and its people forgotten, and the failure is said", async () => {
    const { dir, access, channel, file } = stand()
    await saveChannelJson(dir, "telegram", { botToken: "111:old" })
    await channel.reconcileFromDisk()
    await channel.start()

    await expect(takeSavedChannels({ channel, access }, async () => {
      await saveChannelJson(dir, "telegram", { removed: true, forgetBefore: new Date(T + 5 * MIN).toISOString() })
      throw new Error("storage is away")
    })).rejects.toThrow("storage is away")

    expect(channel.isConnected("telegram")).toBe(false)
    expect(Object.keys(file().users)).toEqual(["42", "700", "705", "user-a", "U704"])
  })
})

/** Storage as the runtime reads it, over an in-memory bucket: the private S3 helpers are swapped out. */
function storageOver(dir: string, objects: Record<string, string>) {
  const storage = new S3SyncService({ bucket: "b", prefix: "bots/x", watcherDebounceMs: 10 }, dir)
  const bucket = new Map(Object.entries(objects).map(([k, v]) => [`bots/x/${k}`, v]))
  const asked: string[] = []
  const s = storage as unknown as Record<string, unknown>
  s.s3List = async (scope: string) => { asked.push(scope); return Array.from(bucket.keys()).filter((k) => k.startsWith(scope)) }
  s.s3Get = async (key: string) => (bucket.has(key) ? Buffer.from(bucket.get(key)!) : null)
  s.s3Put = async (key: string, body: Buffer) => { bucket.set(key, body.toString()) }
  s.s3Delete = async (key: string) => { bucket.delete(key) }
  return { storage, bucket, asked }
}

describe("channelsWereSaved — what the hub's channels_saved runs", () => {
  const FILE = "bots/x/data/channels/telegram.json"

  test("the channel folder is pulled from storage: a bot a console disconnected is stopped, its people are forgotten, and the agent's older copy is not pushed back", async () => {
    const { dir, access, channel, file } = stand()
    const { storage, bucket, asked } = storageOver(dir, { "data/channels/telegram.json": JSON.stringify({ botToken: "111:old" }), "SOUL.md": "soul" })
    await storage.pull()
    await channel.reconcileFromDisk()
    await channel.start()
    expect(channel.isConnected("telegram")).toBe(true)
    const saved = JSON.stringify({ removed: true, forgetBefore: new Date(T + 5 * MIN).toISOString() })
    bucket.set(FILE, saved)
    asked.length = 0

    await channelsWereSaved({ channel, access }, storage)

    expect(asked).toEqual(["bots/x/data/channels/"])
    expect(channel.isConnected("telegram")).toBe(false)
    expect(Object.keys(file().users)).toEqual(["42", "700", "705", "user-a", "U704"])
    await storage.push()
    expect(bucket.get(FILE)).toBe(saved)
  })

  test("storage that is away is said in the log and nowhere else: nobody waits for this, and nothing is changed", async () => {
    const { access, channel, file } = stand()

    await channelsWereSaved({ channel, access }, { pull: () => Promise.reject(new Error("storage is away")) })

    expect(file()).toEqual(store())
  })

  test("without storage the folder on disk is what is read again", async () => {
    const { dir, access, channel, file } = stand()
    await saveChannelJson(dir, "telegram", { removed: true, forgetBefore: T })

    await channelsWereSaved({ channel, access })

    expect(Object.keys(file().users)).toEqual(["42", "700", "703", "705", "user-a", "U704"])
  })
})
