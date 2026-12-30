import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import type { Socket } from "socket.io-client"
import { BotService } from "./bot.service"
import { HUB_SILENT_WORDS, refusalWords, writerOf } from "./door"
import { AccessModule } from "../../access/access.module"
import type { StrategyName } from "../../access/domain/access.types"
import { ChannelModule } from "../../../setup/channel/channel.module"
import type { ChannelService } from "../../../setup/channel/domain/channel.service"
import { buildMessage, type Message } from "../../../setup/channel/domain/channel.types"

/**
 * A messenger message is asked about before it is answered (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §1 and §2). The real
 * access module and the real channel module stand behind the route; the hub
 * is the other end of the agent's socket, played here, on an address nothing
 * listens on.
 */

const ENV_KEYS = ["RANCH_API_TOKEN", "BRIDLE_API_KEY", "BRIDLE_AGENT_ID"] as const
const had = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const stops: Array<() => Promise<void>> = []

beforeEach(() => {
  process.env.RANCH_API_TOKEN = "agent-token"
  process.env.BRIDLE_API_KEY = "hub-key"
  process.env.BRIDLE_AGENT_ID = "agent-1"
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  jest.useRealTimers()
  for (const k of ENV_KEYS) {
    if (had[k] === undefined) delete process.env[k]
    else process.env[k] = had[k]
  }
})

const SAYS = ["messenger_message"]

async function stand(opts: { rule?: StrategyName; store?: unknown; says?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "messenger-question-"))
  const path = join(dir, "data", "access.json")
  if (opts.store) {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(path, JSON.stringify(opts.store, null, 2))
  }
  const access = AccessModule.create(dir, ["42"], { accessStrategy: opts.rule })

  const sent: Array<{ channel: string; to: string; text: string }> = []
  const channel = new ChannelModule([{ type: "bridle", apiUrl: "http://127.0.0.1:9" }])
  const service = (channel as unknown as { service: ChannelService }).service
  service.add({
    name: "telegram",
    start: async () => {},
    stop: async () => {},
    onMessage: () => {},
    send: async (to: string, text: string) => { sent.push({ channel: "telegram", to, text }) },
  })
  await channel.start()
  stops.push(() => channel.stop())

  // The hub's end of the agent's socket.
  const socket = (service.get("bridle") as unknown as { repository: { socket: Socket } }).repository.socket
  const asked: unknown[] = []
  /** What the hub answers a question with; undefined is a hub that says nothing. */
  const hub: { answer?: unknown } = { answer: { admitted: true } }
  const emit = socket.emit.bind(socket)
  socket.emit = ((event: string, ...args: unknown[]) => {
    if (event === "message") {
      const out = args[0] as { clientId: string; text: string }
      sent.push({ channel: "bridle", to: out.clientId, text: out.text })
      return socket
    }
    if (event !== "messenger_message") return emit(event, ...args)
    asked.push(args[0])
    if (hub.answer === undefined) return emit(event, ...args)
    ;(args[1] as (err: null, answer: unknown) => void)(null, hub.answer)
    return socket
  }) as Socket["emit"]
  const hears = (event: string, data?: unknown) => {
    for (const listener of socket.listeners(event)) listener(data)
  }
  /** The socket connects, and the hub answers the handshake, or says nothing. */
  const connects = (says?: string[]) => {
    hears("connect")
    if (says) hears("welcome", { capabilities: says })
  }
  connects(opts.says)

  const commands: string[] = []
  let model = 0
  const bot = new BotService({
    access,
    commands: {
      handle: async (ctx: { text: string }) => {
        commands.push(ctx.text)
        if (ctx.text === "/memory") return { handled: true, passthrough: "What do you remember about me?" }
        return { handled: ctx.text.startsWith("/") }
      },
    } as never,
    tasks: { getRunningBySessionId: () => [], cancelAll: () => 0, inject: () => false } as never,
    // The router is the first thing that asks the model.
    router: { route: async () => { model++; return { kind: "new" } }, clear: () => {} } as never,
    session: { append: async () => {} } as never,
    channel,
    stopPhrases: new Set(["stop"]),
  })

  /** The chat writes, is refused, and a bot administrator lets it in. */
  const letIn = async (msg: Message) => {
    await bot.route(msg, "s")
    access.approve(access.getUser(msg.from)!.accessCode!)
    sent.length = 0
  }
  return { bot, access, sent, asked, hub, connects, commands, model: () => model, file: () => readFileSync(path, "utf-8"), letIn }
}

const tg = (from: string, text: string, member?: number): Message =>
  buildMessage({
    id: "m", text, from, channel: "telegram", ts: 1,
    metadata: member === undefined
      ? { chatId: Number(from), fromUserId: Number(from), channel: "dm" }
      : { chatId: Number(from), fromUserId: member, channel: "group", isGroup: true },
  })
const hubMsg = (from: string, text: string, extra: Partial<Message> = {}): Message =>
  buildMessage({ id: "m", text, from, channel: "bridle", ts: 1, ...extra })
/** A console message of a person Ranch signed in, as the hub sends it. */
const person = (text: string, account = "user-b"): Message =>
  hubMsg(account, text, { acting: { token: "acting-1", role: "User" }, user: { id: account } })

const turn = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

describe("writerOf", () => {
  test("in a Telegram group it is the member who wrote, not the group", () => {
    expect(writerOf(tg("-100", "hi", 9001))).toBe("9001")
    expect(writerOf(tg("555", "hi"))).toBe("555")
  })

  test("where nothing says who wrote, it is the chat", () => {
    expect(writerOf(buildMessage({ id: "m", text: "hi", from: "-100", channel: "telegram", ts: 1 }))).toBe("-100")
    expect(writerOf(buildMessage({ id: "m", text: "hi", from: "U1", channel: "slack", ts: 1, metadata: { fromUserId: 7 } }))).toBe("U1")
  })
})

/**
 * Compatibility (a): Ranch v0.3.236 answers the handshake with nothing. This
 * runtime then asks nothing and answers messengers as 0.47.0 does.
 */
describe("a hub that says nothing", () => {
  test("is never asked, and nothing changes: who was answered is answered, and nothing is written", async () => {
    for (const rule of ["approval", "public"] as const) {
      const { bot, access, sent, asked, file, letIn } = await stand({ rule })
      // Under a rule that answers everyone nobody is let in: there is no record to keep.
      const letInBefore = rule === "approval" ? (await letIn(tg("777", "hello")), JSON.parse(file()).users["777"]) : undefined

      expect(await bot.route(tg("777", "hello"), "s")).toEqual({ action: "new-task" })
      expect(await bot.route(tg("777", "/memory"), "s")).toEqual({ action: "passthrough", text: "What do you remember about me?" })
      expect(await bot.route(tg("42", "hello"), "s")).toEqual({ action: "new-task" })
      // A group nobody let in: a code under one rule, an answer under the other.
      expect(await bot.route(tg("-100", "[From @sam in group] hello", 9001), "s")).toEqual(
        rule === "approval" ? { action: "handled" } : { action: "new-task" },
      )

      expect(asked).toEqual([])
      expect(sent).toEqual(
        rule === "approval" ? [{ channel: "telegram", to: "-100", text: refusalWords(access.getUser("-100")!.accessCode, "group") }] : [],
      )
      expect(access.getUser("777")).toEqual(letInBefore)
    }
  })

  test("a hub that says only what this runtime does not know is not asked either", async () => {
    const { bot, asked } = await stand({ rule: "public", says: ["something_newer"] })

    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "new-task" })

    expect(asked).toEqual([])
  })
})

describe("where the hub said messenger_message", () => {
  test("admitted: the message goes on, and the hub was told who wrote and that somebody let the chat in", async () => {
    const { bot, sent, asked, letIn, model } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))

    expect(await bot.route(tg("777", "hello"), "s")).toEqual({ action: "new-task" })

    expect(asked).toStrictEqual([{ channel: "telegram", from: "777", open: false }])
    expect(sent).toEqual([])
    expect(model()).toBe(1)
  })

  test("a chat a person confirmed as their own is asked about with that account", async () => {
    const { bot, access, asked } = await stand({ says: SAYS })
    await bot.route(tg("555", "hello"), "s")
    await bot.route(person(access.getUser("555")!.accessCode!), "s")

    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "new-task" })

    expect(asked).toStrictEqual([{ channel: "telegram", from: "555", open: false, by: "user-b" }])
  })

  test("in a group the hub is told the member who wrote, not the group", async () => {
    const { bot, asked, letIn } = await stand({ says: SAYS })
    await letIn(tg("-100", "[From @sam in group] hello", 9001))

    await bot.route(tg("-100", "[From @kim in group] hello", 9002), "s")

    expect(asked).toStrictEqual([{ channel: "telegram", from: "9002", open: false }])
  })

  test("under a rule that answers everyone the chat passed only because of the rule", async () => {
    for (const rule of ["public", "open"] as const) {
      const { bot, asked } = await stand({ rule, says: SAYS })

      expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "new-task" })

      expect(asked).toStrictEqual([{ channel: "telegram", from: "555", open: true }])
    }
  })

  test("refused: the hub's line goes to the person as received, the model is not asked, and the chat stays let in", async () => {
    const { bot, access, sent, hub, letIn, model } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))
    hub.answer = { admitted: false, line: "This agent has answered enough for today. Come back *tomorrow*.", retryAfterMs: 60_000 }

    expect(await bot.route(tg("777", "hello"), "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([{ channel: "telegram", to: "777", text: "This agent has answered enough for today. Come back *tomorrow*." }])
    expect(model()).toBe(0)
    expect(access.isAllowed("777")).toBe(true)
  })

  test("ended: the line is sent, the chat is forgotten, and its next message gets a code like a newcomer's", async () => {
    const { bot, access, sent, asked, hub, model } = await stand({ says: SAYS })
    await bot.route(tg("555", "hello"), "s")
    await bot.route(person(access.getUser("555")!.accessCode!), "s")
    sent.length = 0
    hub.answer = { admitted: false, line: "Your access to this agent has ended.", ended: true }

    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "handled" })
    expect(sent).toEqual([{ channel: "telegram", to: "555", text: "Your access to this agent has ended." }])
    expect(access.getUser("555")).toBeUndefined()

    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "handled" })
    expect(sent[1]).toEqual({ channel: "telegram", to: "555", text: refusalWords(access.getUser("555")!.accessCode, "private") })
    expect(asked.length).toBe(1)
    expect(model()).toBe(0)
  })

  test("no answer in 5 s: the person is told the agent cannot answer right now, and the model is not asked", async () => {
    jest.useFakeTimers()
    const { bot, access, sent, asked, hub, letIn, model } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))
    hub.answer = undefined

    let route: unknown
    void bot.route(tg("777", "hello"), "s").then((r) => { route = r })
    await turn()
    expect(asked.length).toBe(1)

    jest.advanceTimersByTime(4_999)
    await turn()
    expect(route).toBeUndefined()
    expect(sent).toEqual([])

    jest.advanceTimersByTime(1)
    await turn()
    expect(route).toEqual({ action: "handled" })
    expect(sent).toEqual([{ channel: "telegram", to: "777", text: "This agent cannot answer right now. Try again in a minute." }])
    expect(HUB_SILENT_WORDS).toBe("This agent cannot answer right now. Try again in a minute.")
    expect(model()).toBe(0)
    expect(access.isAllowed("777")).toBe(true)
  })

  test("an answer that does not say `admitted: true` is a refusal, in the runtime's words where the hub gave none", async () => {
    const { bot, sent, hub, letIn, model } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))

    for (const answer of [{}, { admitted: "true" }, { admitted: false }]) {
      hub.answer = answer
      expect(await bot.route(tg("777", "hello"), "s")).toEqual({ action: "handled" })
    }

    expect(sent).toEqual(Array(3).fill({ channel: "telegram", to: "777", text: HUB_SILENT_WORDS }))
    expect(model()).toBe(0)
  })

  test("not asked about: a bot administrator's chat, a newcomer refused at the door, a command answered without the model, a stop, and the console", async () => {
    const { bot, asked, letIn, commands } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))

    const quiet: Array<[Message, string]> = [
      [tg("42", "hello"), "new-task"],
      [tg("42", "/memory"), "passthrough"],
      [tg("555", "hello"), "handled"],
      [tg("555", "/start"), "handled"],
      [tg("777", "/help"), "handled"],
      [tg("777", "Stop."), "handled"],
      [person("hello"), "new-task"],
      [hubMsg("share-7", "hello", { admitted: true }), "new-task"],
      [hubMsg("user-a", "hello", { admin: true, acting: { token: "acting-1", role: "Admin" }, user: { id: "user-a" } }), "new-task"],
      [hubMsg("anon-1", "hello"), "handled"],
    ]
    for (const [msg, action] of quiet) expect((await bot.route(msg, "s")).action).toBe(action as never)

    expect(asked).toEqual([])
    expect(commands).toContain("/help")
  })

  test("a scheduled job addressed to a chat that was let in, and a message from another messenger, are asked about like any other", async () => {
    const { bot, access, asked, letIn } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))
    access.approve(access.registerPending("U777", { channel: "slack", private: false }).accessCode!)

    const job = buildMessage({ id: "job", text: "The daily digest", from: "777", channel: "telegram", ts: 1, scheduled: true })
    const slack = buildMessage({ id: "m", text: "hello", from: "U777", channel: "slack", ts: 1, metadata: { channel: "D1" } })
    expect(await bot.route(job, "s")).toEqual({ action: "new-task" })
    expect(await bot.route(slack, "s")).toEqual({ action: "new-task" })

    expect(asked).toStrictEqual([
      { channel: "telegram", from: "777", open: false },
      { channel: "slack", from: "U777", open: false },
    ])
  })

  test("a command the model answers is asked about before it is passed on", async () => {
    const { bot, sent, asked, hub, letIn } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))

    expect(await bot.route(tg("777", "/memory"), "s")).toEqual({ action: "passthrough", text: "What do you remember about me?" })
    expect(asked.length).toBe(1)

    hub.answer = { admitted: false, line: "Not today." }
    expect(await bot.route(tg("777", "/memory"), "s")).toEqual({ action: "handled" })
    expect(sent).toEqual([{ channel: "telegram", to: "777", text: "Not today." }])
  })

  test("a reconnect to a hub that no longer says it stops the asking", async () => {
    const { bot, asked, connects, letIn } = await stand({ says: SAYS })
    await letIn(tg("777", "hello"))
    await bot.route(tg("777", "hello"), "s")
    expect(asked.length).toBe(1)

    connects()

    expect(await bot.route(tg("777", "hello"), "s")).toEqual({ action: "new-task" })
    expect(asked.length).toBe(1)

    connects(SAYS)
    await bot.route(tg("777", "hello"), "s")
    expect(asked.length).toBe(2)
  })
})

/**
 * Compatibility (b): a store written by 0.47.0, or by Ranch, which writes the
 * agent's creator under their console id and `strategyOverride`.
 */
describe("a store written by 0.47.0 or by Ranch, where the hub said messenger_message", () => {
  const store = () => ({
    users: {
      "user-a": { userId: "user-a", status: "active", createdAt: 1, activatedAt: 1 },
      "777": { userId: "777", status: "active", accessCode: "1A2B3C", createdAt: 5, activatedAt: 9, note: "kept" },
    },
    strategyOverride: { name: "approval" },
    writtenBy: "ranch",
  })

  test("its people are asked about with no account, and are answered", async () => {
    const { bot, asked } = await stand({ store: store(), says: SAYS })

    expect(await bot.route(tg("777", "hello"), "s")).toEqual({ action: "new-task" })

    expect(asked).toStrictEqual([{ channel: "telegram", from: "777", open: false }])
  })

  test("an end said of a chat no account confirmed is a refusal and no more: nobody's reach decides about the people an administrator let in", async () => {
    const { bot, access, sent, hub, file, model } = await stand({ store: store(), says: SAYS })
    hub.answer = { admitted: false, line: "Your access to this agent has ended.", ended: true }

    expect(await bot.route(tg("777", "hello"), "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([{ channel: "telegram", to: "777", text: "Your access to this agent has ended." }])
    expect(model()).toBe(0)
    expect(access.isAllowed("777")).toBe(true)
    expect(JSON.parse(file()).users["777"]).toEqual(store().users["777"])
  })

  test("forgetting a chat an account confirmed keeps every key this code does not know", async () => {
    const confirmed = {
      userId: "555", status: "active", accessCode: "4D5E6F", createdAt: 5, codeAt: 5, activatedAt: 9,
      channel: "telegram", private: true, by: "user-b",
    }
    const { bot, hub, file } = await stand({ store: { ...store(), users: { ...store().users, "555": confirmed } }, says: SAYS })
    hub.answer = { admitted: false, line: "Your access to this agent has ended.", ended: true }

    await bot.route(tg("555", "hello"), "s")

    // The bot administrator's own record is the access module's, written at its start.
    const { "42": admin, ...users } = JSON.parse(file()).users
    expect(admin).toMatchObject({ userId: "42", status: "admin" })
    expect({ ...JSON.parse(file()), users }).toEqual(store())
  })
})
