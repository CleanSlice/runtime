import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { BotService } from "./bot.service"
import { chatKindOf, refusalWords } from "./door"
import { AccessModule } from "../../access/access.module"
import { LET_IN_WORDS } from "../../access/domain/letIn"
import type { StrategyName } from "../../access/domain/access.types"
import { buildMessage, type Message } from "../../../setup/channel/domain/channel.types"

/**
 * The door of an agent (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §3, §4 and §7), with the
 * real access module behind it: who may confirm a chat, that a chat which is
 * not let in gets its code and nothing else, and the words.
 */

const DONE = "Done. That chat can write to this agent now."

function stand(opts: { rule?: StrategyName; store?: unknown; allowlist?: string[]; deadChannel?: string; hubSilent?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "door-"))
  if (opts.store) {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(join(dir, "data", "access.json"), JSON.stringify(opts.store))
  }
  const access = AccessModule.create(dir, ["admin", "42"], { accessStrategy: opts.rule, allowlist: opts.allowlist })
  const sent: Array<{ channel: string; to: string; text: string }> = []
  const commands: Array<{ text: string; isAdmin?: boolean }> = []
  const bot = new BotService({
    access,
    commands: {
      handle: async (ctx: { text: string; isAdmin?: boolean }) => {
        commands.push({ text: ctx.text, isAdmin: ctx.isAdmin })
        if (ctx.text === "/memory") return { handled: true, passthrough: "What do you remember about me?" }
        return { handled: ctx.text.startsWith("/") }
      },
    } as never,
    tasks: { getRunningBySessionId: () => [], cancelAll: () => 0, inject: () => false } as never,
    router: { route: async () => ({ kind: "new" }), clear: () => {} } as never,
    session: { append: async () => {} } as never,
    channel: {
      send: async (channel: string, to: string, text: string) => {
        if (channel === opts.deadChannel) throw new Error(`Channel not found: ${channel}`)
        sent.push({ channel, to, text })
      },
      // A hub that answers the question about a messenger message, and lets
      // every one on; `hubSilent` is a hub that said nothing of what it can do.
      bridleAnswersMessenger: () => !opts.hubSilent,
      askBridleAboutMessenger: async () => ({ admitted: true }),
    } as never,
    stopPhrases: new Set(["stop"]),
  })
  /** The chat writes, is refused, and this is the code it was told. */
  const codeFor = async (msg: Message) => {
    await bot.route(msg, "s")
    sent.length = 0
    return access.getUser(msg.from)!.accessCode!
  }
  return { bot, access, sent, commands, codeFor }
}

const tg = (from: string, text: string, kind: "dm" | "group" = "dm"): Message =>
  buildMessage({
    id: "m", text, from, channel: "telegram", ts: 1,
    metadata: { chatId: Number(from), channel: kind, ...(kind === "group" ? { isGroup: true } : {}) },
  })
const hub = (from: string, text: string, extra: Partial<Message> = {}): Message =>
  buildMessage({ id: "m", text, from, channel: "bridle", ts: 1, ...extra })
/** A console message of a person Ranch signed in, as the hub sends it; `from` is their conversation. */
const person = (text: string, account = "user-b", from = account): Message =>
  hub(from, text, { acting: { token: "acting-1", role: "User" }, user: { id: account } })

describe("chatKindOf", () => {
  test("Telegram says whether the chat is one person's or a group", () => {
    expect(chatKindOf(tg("555", "hi"))).toBe("private")
    expect(chatKindOf(tg("-100", "hi", "group"))).toBe("group")
  })

  test("a chat nothing is said about is neither", () => {
    expect(chatKindOf(hub("anon-1", "hi"))).toBeUndefined()
    expect(chatKindOf(buildMessage({ id: "m", text: "hi", from: "555", channel: "telegram", ts: 1 }))).toBeUndefined()
    expect(chatKindOf(buildMessage({ id: "m", text: "hi", from: "U1", channel: "slack", ts: 1, metadata: { channel: "D1" } }))).toBeUndefined()
    expect(chatKindOf(hub("anon-1", "hi", { metadata: { channel: "dm" } }))).toBeUndefined()
  })
})

describe("refusalWords — the contract's section 7", () => {
  test("a newcomer in a private chat", () => {
    expect(refusalWords("A1B2C3", "private")).toBe(
      "This bot answers only people it has let in. Your code: A1B2C3. If you use this agent in Ranch, send the code to it in its chat there. If not, give it to the bot's administrator.",
    )
  })

  test("a newcomer that is a group", () => {
    expect(refusalWords("A1B2C3", "group")).toBe(
      "This bot answers only chats it has let in. A group is let in by the bot's administrator. Code: A1B2C3",
    )
  })

  test("a newcomer nothing is said about is not sent to Ranch, where the code would not be taken", () => {
    expect(refusalWords("A1B2C3", undefined)).toBe(
      "This bot answers only people it has let in. Your code: A1B2C3. Give it to the bot's administrator.",
    )
  })

  test("under a rule that gives no code, none is promised", () => {
    expect(refusalWords(undefined, "private")).toBe("This bot answers only people it has let in.")
  })
})

describe("BotService.route — a chat that is not let in gets its code and nothing else", () => {
  test("on any message, the start command included, and no command is run for it", async () => {
    const { bot, access, sent, commands } = stand()

    for (const text of ["/start", "/help", "/memory", "/access public", "hello"]) {
      expect(await bot.route(tg("555", text), "s")).toEqual({ action: "handled" })
    }

    const code = access.getUser("555")!.accessCode!
    expect(sent).toEqual(Array(5).fill({ channel: "telegram", to: "555", text: refusalWords(code, "private") }))
    expect(commands).toEqual([])
    expect(access.getStrategyName()).toBe("approval")
  })

  test("a group is told in its own words, and its code is noted as a group's", async () => {
    const { bot, access, sent } = stand()

    await bot.route(tg("-100", "[From @sam in group] /start", "group"), "s")

    const user = access.getUser("-100")!
    expect(sent).toEqual([{ channel: "telegram", to: "-100", text: refusalWords(user.accessCode, "group") }])
    expect(user).toMatchObject({ channel: "telegram", private: false })
  })

  test("a visitor of an embed is told to give the code to the administrator", async () => {
    const { bot, access, sent } = stand()

    await bot.route(hub("anon-1", "hello"), "s")

    expect(sent[0]!.text).toBe(refusalWords(access.getUser("anon-1")!.accessCode, undefined))
    expect(access.getUser("anon-1")).toMatchObject({ channel: "bridle", private: false })
  })

  test("under a rule that refuses without codes, the door still comes first", async () => {
    const { bot, sent, commands } = stand({ rule: "allowlist", allowlist: ["777"] })

    expect(await bot.route(tg("555", "/start"), "s")).toEqual({ action: "handled" })
    expect(await bot.route(tg("777", "/start"), "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([{ channel: "telegram", to: "555", text: "This bot answers only people it has let in." }])
    expect(commands.map((c) => c.text)).toEqual(["/start"])
  })

  test("under a rule that answers everyone nothing changes: the command is run and nobody is given a code", async () => {
    for (const rule of ["public", "open"] as const) {
      const { bot, access, sent, commands } = stand({ rule })

      expect(await bot.route(tg("555", "/start"), "s")).toEqual({ action: "handled" })
      expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "new-task" })

      expect(commands).toEqual([{ text: "/start", isAdmin: false }, { text: "hello", isAdmin: false }])
      expect(sent).toEqual([])
      expect(access.getUser("555")).toBeUndefined()
    }
  })

  test("a scheduled job addressed to such a chat is given no code, and the code the chat was told stays its own", async () => {
    const { bot, access, sent, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))
    const job = (to: string): Message =>
      buildMessage({ id: "job", text: "The daily digest", from: to, channel: "telegram", ts: 1, scheduled: true })

    expect(await bot.route(job("555"), "s")).toEqual({ action: "handled" })
    expect(await bot.route(job("556"), "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([])
    expect(access.getUser("555")).toMatchObject({ status: "pending", accessCode: code, private: true })
    expect(access.getUser("556")).toBeUndefined()
    expect(await bot.route(person(code), "s")).toEqual({ action: "handled" })
    expect(access.isAllowed("555")).toBe(true)
  })
})

describe("BotService.route — a person Ranch signed in confirms their own chat", () => {
  test("their private chat's code lets it in: the person is told in that messenger, the sender in the console, and neither a command nor the model is asked", async () => {
    const { bot, access, sent, commands, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))

    expect(await bot.route(person(code), "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([
      { channel: "telegram", to: "555", text: LET_IN_WORDS },
      { channel: "bridle", to: "user-b", text: DONE },
    ])
    expect(LET_IN_WORDS).toBe("You have been let in. Write your message.")
    expect(commands).toEqual([])
    expect(access.getUser("555")).toMatchObject({ status: "active", channel: "telegram", by: "user-b" })
    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "new-task" })
  })

  test("typed in lower case with spaces around, it is the same code", async () => {
    const { bot, access, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))

    expect(await bot.route(person(`  ${code.toLowerCase()} `), "s")).toEqual({ action: "handled" })
    expect(access.isAllowed("555")).toBe(true)
  })

  test("a message that equals no waiting code goes on as any other: nothing is swallowed because it looks like a code", async () => {
    const { bot, sent, commands } = stand()

    for (const text of ["C0FFEE", "123456", "decade"]) {
      expect(await bot.route(person(text), "s")).toEqual({ action: "new-task" })
    }

    expect(sent).toEqual([])
    expect(commands.map((c) => c.text)).toEqual(["C0FFEE", "123456", "decade"])
  })

  test("nobody else's message is taken as a code: a share visitor, an embed, another agent, a messenger chat, a token with no account behind it", async () => {
    const { bot, access, sent, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))
    access.approve(await codeFor(tg("777", "hello")))

    const others: Message[] = [
      hub("share-7", code, { admitted: true }),
      hub("embed-1", code, { user: { id: "embed-1" } }),
      hub("embed-2", code, { admitted: true, user: { id: "embed-2" } }),
      hub("peer:connection-1:ctx-1", code, { handover: { token: "handover-1" }, acting: { token: "acting-1", role: "User" }, user: { id: "user-b" } }),
      tg("777", code),
      buildMessage({ id: "m", text: code, from: "777", channel: "telegram", ts: 1, acting: { token: "acting-1" }, user: { id: "user-b" } }),
      hub("user-b", code, { acting: { token: "acting-1" } }),
    ]
    for (const msg of others) await bot.route(msg, "s")

    expect(access.getUser("555")).toMatchObject({ status: "pending", accessCode: code })
    expect(sent.filter((s) => s.to === "555" || s.text === DONE)).toEqual([])
  })

  test("a group's code is not theirs to confirm, and their message goes on", async () => {
    const { bot, access, sent, codeFor } = stand()
    const code = await codeFor(tg("-100", "hello", "group"))

    expect(await bot.route(person(code), "s")).toEqual({ action: "new-task" })

    expect(access.isAllowed("-100")).toBe(false)
    expect(sent).toEqual([])
  })

  test("confirming another chat takes the first one out: its next message gets a code", async () => {
    const { bot, access, sent, codeFor } = stand()
    await bot.route(person(await codeFor(tg("555", "hello"))), "s")
    await bot.route(person(await codeFor(tg("556", "hello"))), "s")
    sent.length = 0

    expect(await bot.route(tg("556", "hello"), "s")).toEqual({ action: "new-task" })
    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([{ channel: "telegram", to: "555", text: refusalWords(access.getUser("555")!.accessCode, "private") }])
  })

  test("after five wrong tries the right code goes on as an ordinary message too", async () => {
    const { bot, access, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))
    const wrong = code === "000000" ? "111111" : "000000"

    for (let i = 0; i < 5; i++) expect(await bot.route(person(wrong), "s")).toEqual({ action: "new-task" })

    expect(await bot.route(person(code), "s")).toEqual({ action: "new-task" })
    expect(access.isAllowed("555")).toBe(false)
  })

  test("the five tries are an account's, not a conversation's: from a sixth conversation the right code is not taken either, and another account's is", async () => {
    const { bot, access, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))
    const wrong = code === "000000" ? "111111" : "000000"

    for (let i = 0; i < 5; i++) {
      expect(await bot.route(person(wrong, "user-b", `conversation-${i}`), "s")).toEqual({ action: "new-task" })
    }

    expect(await bot.route(person(code, "user-b", "conversation-5"), "s")).toEqual({ action: "new-task" })
    expect(access.isAllowed("555")).toBe(false)
    expect(await bot.route(person(code, "user-c"), "s")).toEqual({ action: "handled" })
    expect(access.getUser("555")).toMatchObject({ status: "active", by: "user-c" })
  })

  test("a code that let a chat in is spent: another account that sends it takes nothing over, and its message goes on", async () => {
    const { bot, access, sent, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))
    await bot.route(person(code), "s")
    sent.length = 0

    expect(await bot.route(person(code, "user-c"), "s")).toEqual({ action: "new-task" })

    expect(access.getUser("555")).toMatchObject({ status: "active", by: "user-b" })
    expect(sent).toEqual([])
  })

  test("a notice that cannot be delivered does not undo it, and the sender is still answered", async () => {
    const { bot, access, sent, codeFor } = stand({ deadChannel: "telegram" })
    await bot.route(tg("555", "hello"), "s").catch(() => {})
    const code = access.getUser("555")!.accessCode!

    expect(await bot.route(person(code), "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([{ channel: "bridle", to: "user-b", text: DONE }])
    expect(access.isAllowed("555")).toBe(true)
  })

  test("the chat stays a visitor: no administrator's commands, and the door again once it is forgotten", async () => {
    const { bot, access, commands, codeFor } = stand()
    await bot.route(person(await codeFor(tg("555", "hello"))), "s")

    await bot.route(tg("555", "/context"), "s")
    expect(commands).toEqual([{ text: "/context", isAdmin: false }])

    access.forget("555")
    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "handled" })
    expect(access.getUser("555")?.status).toBe("pending")
  })
})

describe("BotService.route — a bot administrator's acceptance", () => {
  test("from the console: the person is told in their own messenger, not in the console, and no account is noted", async () => {
    const { bot, access, sent, codeFor } = stand()
    const code = await codeFor(tg("555", "hello"))

    const admin = hub("user-a", `let ${code} in`, { admin: true, acting: { token: "acting-1", role: "Admin" }, user: { id: "user-a" } })
    expect(await bot.route(admin, "s")).toEqual({ action: "handled" })

    expect(sent).toEqual([
      { channel: "telegram", to: "555", text: LET_IN_WORDS },
      { channel: "bridle", to: "user-a", text: "✅ User 555 approved." },
    ])
    expect(access.getUser("555")).toMatchObject({ status: "active", channel: "telegram" })
    expect(access.getUser("555")!.by).toBeUndefined()
  })

  test("from a messenger: a group's code is theirs to accept, and a visitor of an embed is told in the console", async () => {
    const { bot, access, sent, codeFor } = stand()
    const groupCode = await codeFor(tg("-100", "hello", "group"))
    const embedCode = await codeFor(hub("anon-1", "hello"))

    await bot.route(tg("42", groupCode), "s")
    await bot.route(tg("42", embedCode), "s")

    expect(sent.filter((s) => s.text === LET_IN_WORDS)).toEqual([
      { channel: "telegram", to: "-100", text: LET_IN_WORDS },
      { channel: "bridle", to: "anon-1", text: LET_IN_WORDS },
    ])
    expect(access.isAllowed("-100")).toBe(true)
    expect(access.isAllowed("anon-1")).toBe(true)
  })

  test("a record from before the messenger was noted is told where the administrator wrote, as it was", async () => {
    const legacy = { users: { "555": { userId: "555", status: "pending", accessCode: "3D4E5F", createdAt: 5 } } }
    const { bot, access, sent } = stand({ store: legacy })

    expect(await bot.route(tg("42", "3D4E5F"), "s")).toEqual({ action: "handled" })

    expect(sent[0]).toEqual({ channel: "telegram", to: "555", text: LET_IN_WORDS })
    expect(access.isAllowed("555")).toBe(true)
  })

  test("their own chat is given no code under any rule", async () => {
    for (const rule of ["approval", "allowlist", "code"] as const) {
      const { bot, sent } = stand({ rule })
      expect(await bot.route(tg("42", "hello"), "s")).toEqual({ action: "new-task" })
      expect(sent).toEqual([])
    }
  })
})

/**
 * Compatibility (a): Ranch v0.3.236 says no capability, never sends
 * `channels_saved` and never writes `forgetBefore`. Its messages are routed
 * as 0.47.0 routed them; only the words and the door-before-commands differ.
 */
describe("BotService.route — on a Ranch that knows nothing of RANCH-128", () => {
  test("a signed-in person's code is an ordinary message there, and nobody is let in: nothing would ever ask about that account again", async () => {
    const { bot, access, sent, commands } = stand({ hubSilent: true })
    await bot.route(tg("555", "hello"), "s")
    const code = access.getUser("555")!.accessCode!
    // The private chat is not sent to Ranch, where its code would not be taken.
    expect(sent).toEqual([{ channel: "telegram", to: "555", text: refusalWords(code, undefined) }])
    sent.length = 0

    expect(await bot.route(person(code), "s")).toEqual({ action: "new-task" })

    expect(access.getUser("555")).toMatchObject({ status: "pending", accessCode: code })
    expect(sent).toEqual([])
    expect(commands.map((c) => c.text)).toEqual([code])
    // A bot administrator's acceptance is what it was.
    expect(await bot.route(tg("42", code), "s")).toEqual({ action: "handled" })
    expect(access.isAllowed("555")).toBe(true)
  })

  test("everybody who was answered is answered, and a newcomer is given a code", async () => {
    const { bot, access, sent, codeFor } = stand({ hubSilent: true })
    access.approve(await codeFor(tg("777", "hello")))

    const answered: Message[] = [
      hub("admin", "hello"),
      hub("user-a", "hello", { admin: true, acting: { token: "acting-1", role: "Admin" }, user: { id: "user-a" } }),
      person("hello"),
      hub("share-7", "hello", { admitted: true }),
      hub("peer:connection-1:ctx-1", "hello", { handover: { token: "handover-1" } }),
      tg("42", "hello"),
      tg("777", "hello"),
    ]
    for (const msg of answered) expect(await bot.route(msg, "s")).toEqual({ action: "new-task" })
    expect(sent).toEqual([])

    expect(await bot.route(tg("555", "hello"), "s")).toEqual({ action: "handled" })
    expect(await bot.route(hub("anon-1", "hello"), "s")).toEqual({ action: "handled" })
    expect(sent.map((s) => s.to)).toEqual(["555", "anon-1"])
  })
})
