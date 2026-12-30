import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { ChannelModule } from "./channel.module"
import { loadChannelJson, loadChannelStatus, saveChannelJson, updateChannelStatus } from "./data/channelFiles"
import { saveTelegramFile, updateTelegramFile } from "./data/repositories/telegram/telegramFile"
import type { IChannelGateway } from "./domain/channel.gateway"

function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "channel-module-"))
  mkdirSync(join(dir, "data"), { recursive: true })
  return dir
}

function mockGateway(name = "mock"): IChannelGateway {
  return {
    name,
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    send: () => Promise.resolve(),
    onMessage: () => {},
  }
}

// resolveBootConfigs / reconcileFromDisk mutate the env mirror — isolate it.
const ENV_KEYS = [
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_NAME", "TELEGRAM_BOT_ADMIN_IDS",
  "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "BRIDLE_URL",
] as const
let envSnapshot: Record<string, string | undefined>

beforeEach(() => {
  envSnapshot = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (envSnapshot[k] === undefined) delete process.env[k]
    else process.env[k] = envSnapshot[k]
  }
})

describe("resolveBootConfigs", () => {
  test("file with credentials wins over env", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "file:token" })
    process.env.TELEGRAM_BOT_TOKEN = "env:token"

    const configs = await ChannelModule.resolveBootConfigs(dir)

    const telegram = configs.find(c => c.type === "telegram")
    expect(telegram).toEqual({ type: "telegram", token: "file:token" })
    expect(process.env.TELEGRAM_BOT_TOKEN).toBe("file:token")
  })

  test("tombstone (removed: true) suppresses the env fallback", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { removed: true })
    process.env.TELEGRAM_BOT_TOKEN = "env:token"

    const configs = await ChannelModule.resolveBootConfigs(dir)

    expect(configs.find(c => c.type === "telegram")).toBeUndefined()
  })

  test("groups-only file (env-configured bot) keeps the env fallback", async () => {
    const dir = agentDir()
    // The group tracker persists groups into telegram.json even when the bot
    // config came from env — that file is NOT a tombstone.
    await saveTelegramFile(dir, {
      groups: { "-100": { id: "-100", type: "group", status: "member", addedAt: 1, lastSeenAt: 2 } },
    })
    process.env.TELEGRAM_BOT_TOKEN = "env:token"

    const configs = await ChannelModule.resolveBootConfigs(dir)

    expect(configs.find(c => c.type === "telegram")).toEqual({ type: "telegram", token: "env:token" })
  })

  test("no file and no env → no telegram config", async () => {
    const dir = agentDir()
    const configs = await ChannelModule.resolveBootConfigs(dir)
    expect(configs.find(c => c.type === "telegram")).toBeUndefined()
  })
})

describe("reconcileFromDisk", () => {
  test("config file that appeared after construction registers the channel", async () => {
    const dir = agentDir()
    // Simulates the k8s boot race: empty disk at construction, S3 pull lands
    // telegram.json before connectChannels().
    const module = new ChannelModule([], dir)
    await saveTelegramFile(dir, { botToken: "123:pulled" })

    await module.reconcileFromDisk()

    const info = await module.listInfo()
    const telegram = info.find(i => i.type === "telegram")
    expect(telegram?.source).toBe("file")
    expect(telegram?.connected).toBe(true) // registered in the service (starts with service.start())
  })

  test("token change on disk replaces the registered gateway", async () => {
    const dir = agentDir()
    const module = new ChannelModule([{ type: "telegram", token: "env:old" }], dir)
    await saveTelegramFile(dir, { botToken: "file:new" })

    await module.reconcileFromDisk()

    expect(process.env.TELEGRAM_BOT_TOKEN).toBe("file:new")
    const telegram = (await module.listInfo()).find(i => i.type === "telegram")
    expect(telegram?.connected).toBe(true)
  })

  test("unchanged config is left alone", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "123:same" })
    const module = new ChannelModule(
      await ChannelModule.resolveBootConfigs(dir),
      dir,
    )

    await module.reconcileFromDisk()

    const telegram = (await module.listInfo()).find(i => i.type === "telegram")
    expect(telegram?.connected).toBe(true)
  })

  test("tombstone deregisters a previously registered channel", async () => {
    const dir = agentDir()
    const module = new ChannelModule([{ type: "telegram", token: "env:old" }], dir)
    await saveTelegramFile(dir, { removed: true })
    process.env.TELEGRAM_BOT_TOKEN = "env:old" // pod env survives until redeploy

    await module.reconcileFromDisk()

    expect((await module.listInfo()).find(i => i.type === "telegram")).toBeUndefined()
    expect(module.send("telegram", "1", "hi")).rejects.toThrow("Channel not found")
  })

  test("mock-only setups are untouched (paddock/test harness)", async () => {
    const dir = agentDir()
    const module = new ChannelModule([{ type: "mock", instance: mockGateway() }], dir)
    await saveTelegramFile(dir, { botToken: "123:abc" })

    await module.reconcileFromDisk()

    expect(module.send("telegram", "1", "hi")).rejects.toThrow("Channel not found")
  })

  test("no agentDir → no-op", async () => {
    const module = new ChannelModule([])
    await module.reconcileFromDisk() // must not throw
  })
})

/**
 * Channels saved from a console while the agent runs (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §5 and §6). `pull`
 * stands for storage: it writes into the folder what a console saved there.
 */
describe("rereadSaved — the channel folder is read again from storage", () => {
  // A Telegram bot that starts asks Telegram: nothing here may leave the machine.
  const realFetch = globalThis.fetch
  const modules: ChannelModule[] = []
  beforeEach(() => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false }))) as unknown as typeof fetch
  })
  afterEach(async () => {
    for (const module of modules.splice(0)) await module.stop()
    globalThis.fetch = realFetch
  })

  async function running(dir: string): Promise<ChannelModule> {
    const module = new ChannelModule(await ChannelModule.resolveBootConfigs(dir), dir)
    modules.push(module)
    await module.start()
    return module
  }
  /** The Telegram bot the module holds: its token, and whether it is polling. */
  const bots = (module: ChannelModule) =>
    (module as unknown as { service: { channels: Array<{ name: string; repository: { token: string; running: boolean } }> } })
      .service.channels.filter(c => c.name === "telegram").map(c => ({ token: c.repository.token, running: c.repository.running }))

  test("a replaced token: the bot that ran is stopped and the new one is started", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:old" })
    const module = await running(dir)
    const old = (module as unknown as { service: { get(name: string): { repository: { running: boolean } } } }).service.get("telegram").repository

    await module.rereadSaved(() => saveTelegramFile(dir, { botToken: "222:new" }))

    expect(old.running).toBe(false)
    expect(bots(module)).toEqual([{ token: "222:new", running: true }])
    expect((await loadChannelStatus(dir)).telegram?.connected).toBe(true)
  })

  test("a removed bot is stopped, though the pod's settings still hold its token", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:old" })
    const module = await running(dir)
    const old = (module as unknown as { service: { get(name: string): { repository: { running: boolean } } } }).service.get("telegram").repository

    await module.rereadSaved(() => saveTelegramFile(dir, { removed: true }))

    expect(process.env.TELEGRAM_BOT_TOKEN).toBe("111:old")
    expect(old.running).toBe(false)
    expect(bots(module)).toEqual([])
    expect((await loadChannelStatus(dir)).telegram).toBeUndefined()
  })

  test("a bot connected for the first time is started", async () => {
    const dir = agentDir()
    const module = await running(dir)

    await module.rereadSaved(() => saveTelegramFile(dir, { botToken: "222:new" }))

    expect(bots(module)).toEqual([{ token: "222:new", running: true }])
  })

  test("a save that changes no token leaves the running bot alone", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:same" })
    const module = await running(dir)
    const same = (module as unknown as { service: { get(name: string): unknown } }).service.get("telegram")

    await module.rereadSaved(() => saveTelegramFile(dir, { botToken: "111:same", adminIds: "42" }))

    expect((module as unknown as { service: { get(name: string): unknown } }).service.get("telegram")).toBe(same)
    expect(bots(module)).toEqual([{ token: "111:same", running: true }])
  })

  test("two saves in a row leave one bot, the last one saved", async () => {
    const dir = agentDir()
    const module = await running(dir)

    const first = module.rereadSaved(() => saveTelegramFile(dir, { botToken: "222:first" }))
    const second = module.rereadSaved(() => saveTelegramFile(dir, { botToken: "333:second" }))
    await Promise.all([first, second])

    expect(bots(module)).toEqual([{ token: "333:second", running: true }])
  })

  test("a read that failed does not stop the next one", async () => {
    const dir = agentDir()
    const module = await running(dir)

    await expect(module.rereadSaved(() => Promise.reject(new Error("storage is away")))).rejects.toThrow("storage is away")
    await module.rereadSaved(() => saveTelegramFile(dir, { botToken: "222:new" }))

    expect(bots(module)).toEqual([{ token: "222:new", running: true }])
  })

  test("the status file is this runtime's own: storage's older copy does not replace it", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:same" })
    const module = await running(dir)
    const own = await loadChannelStatus(dir)
    expect(own.telegram?.connected).toBe(true)

    await module.rereadSaved(() => updateChannelStatus(dir, "telegram", { connected: false, error: "from the run before", updatedAt: 1 }))

    expect(await loadChannelStatus(dir)).toEqual(own)
  })

  test("without storage the folder on disk is what is read again", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:old" })
    const module = await running(dir)
    await saveTelegramFile(dir, { removed: true })

    await module.rereadSaved()

    expect(bots(module)).toEqual([])
  })

  test("before the channels were started it only registers, as a reconcile at start does", async () => {
    const dir = agentDir()
    const module = new ChannelModule([], dir)
    modules.push(module)

    await module.rereadSaved(() => saveTelegramFile(dir, { botToken: "222:new" }))

    expect(bots(module)).toEqual([{ token: "222:new", running: false }])
  })

  test("a read that broke half way: what did arrive is taken, a removed bot is stopped, and the failure is still said", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:old" })
    const module = await running(dir)

    await expect(module.rereadSaved(async () => {
      await saveTelegramFile(dir, { removed: true })
      throw new Error("storage is away")
    })).rejects.toThrow("storage is away")

    expect(bots(module)).toEqual([])
    expect((await loadChannelStatus(dir)).telegram).toBeUndefined()
  })

  test("a group registry save that falls into the read waits for it, and patches what the console saved", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:same" })
    const module = await running(dir)
    const groups = { "-100": { id: "-100", type: "group" as const, status: "member", addedAt: 1, lastSeenAt: 2 } }
    let arrive!: () => void
    const storage = new Promise<void>((resolve) => { arrive = resolve })

    const read = module.rereadSaved(async () => {
      await storage
      await saveTelegramFile(dir, { botToken: "111:same", adminIds: "42" })
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const save = updateTelegramFile(dir, { groups })
    await new Promise((resolve) => setTimeout(resolve, 10))
    arrive()
    await Promise.all([read, save])

    expect(await loadChannelJson(dir, "telegram")).toEqual({ botToken: "111:same", adminIds: "42", groups })
  })

  test("the agent's own channel tool and a save from a console at once leave one bot, the one saved last", async () => {
    const dir = agentDir()
    const module = await running(dir)
    // Telegram answers slowly: the tool is still starting its bot when the save arrives.
    globalThis.fetch = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return new Response(JSON.stringify({ ok: false }))
    }) as unknown as typeof fetch

    const tool = module.setTelegram({ botToken: "111:from-the-tool" })
    const saved = module.rereadSaved(() => saveTelegramFile(dir, { botToken: "222:from-the-console" }))
    await Promise.all([tool, saved])

    expect(bots(module)).toEqual([{ token: "222:from-the-console", running: true }])
    expect(await loadChannelJson(dir, "telegram")).toMatchObject({ botToken: "222:from-the-console" })
  })
})

describe("forgetBefore — the disconnect a console noted in the channel file", () => {
  const T = Date.parse("2026-12-30T09:00:00.000Z")
  /** The value as the file holds it, by which a time that had to be made up is applied once. */
  const WRITTEN = JSON.stringify("2026-12-30T09:00:00.000Z")

  test("a file that notes none, as every file Ranch v0.3.236 wrote, forgets nobody", async () => {
    const dir = agentDir()
    expect(await new ChannelModule([], dir).forgetBefore()).toEqual([])

    await saveChannelJson(dir, "telegram", { botToken: "111:abc", adminIds: "42", savedAt: "2026-12-29T10:00:00.000Z" })
    expect(await new ChannelModule([], dir).forgetBefore()).toEqual([])
  })

  test("is the messenger and the time, written as Ranch writes its times or as a number of ms", async () => {
    const dir = agentDir()

    await saveTelegramFile(dir, { botToken: "111:abc", forgetBefore: "2026-12-30T09:00:00.000Z" })
    expect(await new ChannelModule([], dir).forgetBefore()).toEqual([{ channel: "telegram", before: T, written: WRITTEN }])

    await saveTelegramFile(dir, { botToken: "111:abc", forgetBefore: T })
    expect(await new ChannelModule([], dir).forgetBefore()).toEqual([{ channel: "telegram", before: T, written: String(T) }])
  })

  test("is read from the file of a disconnected bot too", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { removed: true, forgetBefore: T })

    expect(await new ChannelModule([], dir).forgetBefore()).toEqual([{ channel: "telegram", before: T, written: String(T) }])
  })

  test("a value that is not a time is a disconnect at a time nobody knows: everybody let in so far is before it, whenever it is read", async () => {
    const dir = agentDir()
    for (const forgetBefore of ["yesterday", true, {}, "", "1798621200000"]) {
      await saveChannelJson(dir, "telegram", { botToken: "111:abc", forgetBefore })

      expect(await new ChannelModule([], dir).forgetBefore()).toEqual([
        { channel: "telegram", before: Infinity, written: JSON.stringify(forgetBefore) },
      ])
    }
  })

  test("the runtime's own rewrites of the file keep it, like every field it does not know", async () => {
    const dir = agentDir()
    await saveChannelJson(dir, "telegram", { botToken: "111:abc", forgetBefore: "2026-12-30T09:00:00.000Z", savedAt: "2026-12-30T09:00:00.000Z" })

    // The group registry's save, and a token set from the agent's own chat tool.
    await updateTelegramFile(dir, { groups: { "-100": { id: "-100", type: "group", status: "member", addedAt: 1, lastSeenAt: 2 } } })
    await updateTelegramFile(dir, { botToken: "222:new", botName: undefined, adminIds: undefined, removed: undefined })

    expect(await loadChannelJson(dir, "telegram")).toMatchObject({
      botToken: "222:new",
      forgetBefore: "2026-12-30T09:00:00.000Z",
      savedAt: "2026-12-30T09:00:00.000Z",
    })
    expect(await new ChannelModule([], dir).forgetBefore()).toEqual([{ channel: "telegram", before: T, written: WRITTEN }])
  })

  test("removing the bot from the agent's own chat keeps it, though everything else in the file goes", async () => {
    const dir = agentDir()
    await saveChannelJson(dir, "telegram", { botToken: "111:abc", forgetBefore: "2026-12-30T09:00:00.000Z", savedAt: "2026-12-30T09:00:00.000Z" })
    const module = new ChannelModule([], dir)

    await module.removeChannel("telegram")

    expect(await loadChannelJson(dir, "telegram")).toEqual({ removed: true, forgetBefore: "2026-12-30T09:00:00.000Z" })
    await saveTelegramFile(dir, { botToken: "111:abc" })
    await module.removeChannel("telegram")
    expect(await loadChannelJson(dir, "telegram")).toEqual({ removed: true })
  })

  test("a test harness with mock channels reads no file", async () => {
    const dir = agentDir()
    await saveTelegramFile(dir, { botToken: "111:abc", forgetBefore: T })

    expect(await new ChannelModule([{ type: "mock", instance: mockGateway() }], dir).forgetBefore()).toEqual([])
  })
})
