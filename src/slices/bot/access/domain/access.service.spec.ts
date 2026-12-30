import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { AccessModule } from "../access.module"
import { ApprovalRepository } from "../data/repositories/approval/approval.repository"
import type { StrategyName } from "./access.types"
import { textForLog } from "./accessCode"

/**
 * Who is let in, and by whom (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §3). A code used to be
 * an administrator's alone to accept, so a person who made an agent in Ranch
 * could not get into their own bot. Now the door notes which chat a code was
 * given to, and a person Ranch signed in confirms their own private chat.
 */

const T0 = new Date("2026-12-30T09:00:00Z").getTime()
const MIN = 60_000
const HOUR = 60 * MIN
const at = (ms: number) => setSystemTime(new Date(T0 + ms))

const dm = { channel: "telegram", private: true }
const group = { channel: "telegram", private: false }
const embed = { channel: "bridle", private: false }

function door(opts: { adminIds?: string[]; store?: unknown; rule?: StrategyName; codes?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "access-"))
  const path = join(dir, "data", "access.json")
  if (opts.store) {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(path, JSON.stringify(opts.store, null, 2))
  }
  const codes = opts.codes
  const access = codes
    ? new AccessModule(dir, opts.adminIds ?? [], new ApprovalRepository(() => codes.shift()!))
    : AccessModule.create(dir, opts.adminIds ?? [], { accessStrategy: opts.rule })
  return { access, file: () => JSON.parse(readFileSync(path, "utf-8")) }
}

afterEach(() => setSystemTime())

describe("a newcomer's code", () => {
  test("is six characters of 0-9A-F, and the record notes the messenger, that the chat is one person's, and when", () => {
    at(0)
    const { access, file } = door()

    const user = access.registerPending("555", dm)

    expect(user.accessCode).toMatch(/^[0-9A-F]{6}$/)
    expect(file().users["555"]).toEqual({
      userId: "555",
      status: "pending",
      accessCode: user.accessCode,
      codeAt: T0,
      createdAt: T0,
      channel: "telegram",
      private: true,
    })
  })

  test("stays the chat's own for as long as it works", () => {
    at(0)
    const { access } = door()
    const first = access.registerPending("555", dm).accessCode

    at(23 * HOUR)

    expect(access.registerPending("555", dm).accessCode).toBe(first!)
  })

  test("works for 24 hours, a minute before the end as at the start", () => {
    at(0)
    const { access } = door()
    const code = access.registerPending("555", dm).accessCode!

    at(24 * HOUR - MIN)

    expect(access.confirmOwn(code, "user-b")?.userId).toBe("555")
  })

  test("after 24 hours nobody can accept it, and the chat's next message gets a new one", () => {
    at(0)
    const { access } = door()
    const old = access.registerPending("555", dm).accessCode!
    access.registerPending("-100", group)
    const groupCode = access.getUser("-100")!.accessCode!

    at(24 * HOUR)

    expect(access.confirmOwn(old, "user-b")).toBeUndefined()
    expect(access.approve(old)).toBeUndefined()
    expect(access.approve(groupCode)).toBeUndefined()
    const next = access.registerPending("555", dm)
    expect(next.accessCode).not.toBe(old)
    expect(next.codeAt).toBe(T0 + 24 * HOUR)
    expect(access.confirmOwn(next.accessCode!, "user-b")?.userId).toBe("555")
  })

  test("no two waiting chats hold the same code", () => {
    const { access } = door({ codes: ["AAAAAA", "AAAAAA", "AAAAAA", "BBBBBB"] })

    expect(access.registerPending("555", dm).accessCode).toBe("AAAAAA")
    expect(access.registerPending("556", dm).accessCode).toBe("BBBBBB")
  })

  test("is told only to the kind of chat it was given to: the same id from elsewhere gets another, and the first one is gone", () => {
    const { access } = door()
    const given = access.registerPending("555", dm).accessCode!

    const elsewhere = access.registerPending("555", embed)

    expect(elsewhere.accessCode).not.toBe(given)
    expect(elsewhere).toMatchObject({ channel: "bridle", private: false })
    expect(access.confirmOwn(given, "user-b")).toBeUndefined()
    expect(access.confirmOwn(elsewhere.accessCode!, "user-b")).toBeUndefined()
  })

  test("is not given to somebody who was blocked", () => {
    const blocked = { userId: "666", status: "blocked" as const, accessCode: "0A0A0A", createdAt: 1 }
    const { access, file } = door({ store: { users: { "666": blocked } } })

    expect(access.registerPending("666", dm)).toEqual(blocked)
    expect(file().users["666"]).toEqual(blocked)
    expect(access.approve("0A0A0A")).toBeUndefined()
  })
})

describe("a person Ranch signed in confirms their own chat", () => {
  test("a match lets the chat in as theirs: the record keeps the messenger, the account and the time", () => {
    at(0)
    const { access, file } = door()
    const code = access.registerPending("555", dm).accessCode!
    expect(access.isAllowed("555")).toBe(false)

    at(5 * MIN)
    const user = access.confirmOwn(code, "user-b")

    expect(user).toMatchObject({ userId: "555", status: "active", channel: "telegram", by: "user-b", activatedAt: T0 + 5 * MIN })
    expect(file().users["555"]).toMatchObject({ status: "active", channel: "telegram", by: "user-b", activatedAt: T0 + 5 * MIN })
    expect(access.isAllowed("555")).toBe(true)
  })

  test("the whole message counts, trimmed and upper-cased", () => {
    const { access } = door({ codes: ["A1B2C3"] })
    access.registerPending("555", dm)

    expect(access.confirmOwn("  a1b2c3 \n", "user-b")?.userId).toBe("555")
  })

  test("a code inside a longer message is not taken: that is an administrator's way", () => {
    const { access } = door({ codes: ["A1B2C3"] })
    access.registerPending("555", dm)

    expect(access.confirmOwn("my code is A1B2C3", "user-b")).toBeUndefined()
    expect(access.confirmOwn("A1B2C3 A1B2C3", "user-b")).toBeUndefined()
    expect(access.isAllowed("555")).toBe(false)
  })

  test("a group's code stays a bot administrator's", () => {
    const { access } = door()
    const code = access.registerPending("-100", group).accessCode!

    expect(access.confirmOwn(code, "user-b")).toBeUndefined()
    expect(access.isAllowed("-100")).toBe(false)
    expect(access.approve(code)?.userId).toBe("-100")
  })

  test("so does one given to a visitor who is not on a messenger, or to a chat nothing was said about", () => {
    const { access } = door()
    const visitor = access.registerPending("anon-1", embed).accessCode!
    const unknown = access.registerPending("anon-2").accessCode!

    expect(access.confirmOwn(visitor, "user-b")).toBeUndefined()
    expect(access.confirmOwn(unknown, "user-b")).toBeUndefined()
    expect(access.approve(visitor)?.userId).toBe("anon-1")
    expect(access.approve(unknown)?.userId).toBe("anon-2")
  })

  test("an account has one confirmed chat per messenger: another takes the first out, and its next message gets a code", () => {
    const { access } = door()
    access.confirmOwn(access.registerPending("555", dm).accessCode!, "user-b")

    access.confirmOwn(access.registerPending("556", dm).accessCode!, "user-b")

    expect(access.isAllowed("556")).toBe(true)
    expect(access.isAllowed("555")).toBe(false)
    expect(access.getUser("555")).toBeUndefined()
    expect(access.registerPending("555", dm).accessCode).toMatch(/^[0-9A-F]{6}$/)
  })

  test("another account's chat, and the same account's chat on another messenger, are left alone", () => {
    const { access } = door()
    access.confirmOwn(access.registerPending("555", dm).accessCode!, "user-b")
    access.confirmOwn(access.registerPending("U555", { channel: "slack", private: true }).accessCode!, "user-b")

    access.confirmOwn(access.registerPending("556", dm).accessCode!, "user-c")

    expect(access.isAllowed("555")).toBe(true)
    expect(access.isAllowed("U555")).toBe(true)
    expect(access.isAllowed("556")).toBe(true)
  })

  test("after five six-character messages in ten minutes that equalled no code, a sender's are not looked up until the ten minutes are over", () => {
    at(0)
    const { access } = door({ codes: ["A1B2C3"] })
    access.registerPending("555", dm)

    for (let i = 0; i < 5; i++) {
      at(i * MIN)
      expect(access.confirmOwn(`00000${i}`, "user-b")).toBeUndefined()
    }
    at(9 * MIN)
    expect(access.confirmOwn("A1B2C3", "user-b")).toBeUndefined()
    expect(access.isAllowed("555")).toBe(false)

    at(10 * MIN)
    expect(access.confirmOwn("A1B2C3", "user-b")?.userId).toBe("555")
  })

  test("the count is each sender's own, and four misses leave the fifth try open", () => {
    at(0)
    const { access } = door({ codes: ["A1B2C3", "D4E5F6"] })
    access.registerPending("555", dm)
    access.registerPending("556", dm)
    for (let i = 0; i < 5; i++) access.confirmOwn(`00000${i}`, "user-b")
    for (let i = 0; i < 4; i++) access.confirmOwn(`00000${i}`, "user-c")

    expect(access.confirmOwn("A1B2C3", "user-b")).toBeUndefined()
    expect(access.confirmOwn("D4E5F6", "user-c")?.userId).toBe("556")
  })

  test("a code that is not theirs to confirm counts as one that equalled none", () => {
    at(0)
    const { access } = door({ codes: ["A1B2C3", "D4E5F6"] })
    access.registerPending("555", dm)
    access.registerPending("-100", group)

    for (let i = 0; i < 5; i++) access.confirmOwn("D4E5F6", "user-b")

    expect(access.confirmOwn("A1B2C3", "user-b")).toBeUndefined()
  })

  test("a message that is not six characters of the alphabet counts for nothing", () => {
    const { access } = door({ codes: ["A1B2C3"] })
    access.registerPending("555", dm)

    for (const text of ["hello", "12345", "1234567", "GHIJKL", "/start", "", "thanks", "ZZZZZZ"]) {
      expect(access.confirmOwn(text, "user-b")).toBeUndefined()
    }

    expect(access.confirmOwn("A1B2C3", "user-b")?.userId).toBe("555")
  })
})

describe("a code somebody sent is kept out of the log", () => {
  test("a message that has a code's shape shows nothing of itself, and any other its start", () => {
    for (const text of ["A1B2C3", "  a1b2c3 \n", "000000"]) expect(textForLog(text, 60)).toBe("(a code)")

    expect(textForLog("hello there", 5)).toBe("hello")
    expect(textForLog("GHIJKL", 60)).toBe("GHIJKL")
    expect(textForLog("1234567", 60)).toBe("1234567")
  })
})

describe("a bot administrator's acceptance", () => {
  test("takes any waiting chat's code, a group's included, keeps the messenger and notes the time and no account", () => {
    at(0)
    const { access, file } = door()
    const person = access.registerPending("555", dm).accessCode!
    const chat = access.registerPending("-100", group).accessCode!

    at(MIN)

    expect(access.approve(person)).toMatchObject({ userId: "555", status: "active", channel: "telegram", activatedAt: T0 + MIN })
    expect(access.approve(chat)).toMatchObject({ userId: "-100", status: "active", channel: "telegram", activatedAt: T0 + MIN })
    expect("by" in file().users["555"]).toBe(false)
    expect("by" in file().users["-100"]).toBe(false)
  })

  test("their own chat is asked for no code under any rule", () => {
    for (const rule of ["approval", "allowlist", "code", "public", "open"] as const) {
      const { access } = door({ adminIds: ["42"], rule })
      expect(access.isAllowed("42")).toBe(true)
    }
  })
})

describe("what the hub's half is built on", () => {
  test("forget: a chat that was let in gets a code at its next message, like a newcomer", () => {
    const { access } = door({ adminIds: ["42"] })
    access.confirmOwn(access.registerPending("555", dm).accessCode!, "user-b")

    expect(access.forget("555")).toBe(true)

    expect(access.isAllowed("555")).toBe(false)
    expect(access.getUser("555")).toBeUndefined()
    expect(access.registerPending("555", dm)).toMatchObject({ status: "pending", accessCode: expect.stringMatching(/^[0-9A-F]{6}$/) })
  })

  test("forget: nobody else is touched, an administrator and a waiting chat least of all", () => {
    const { access } = door({ adminIds: ["42"] })
    const waiting = access.registerPending("556", dm).accessCode

    expect(access.forget("42")).toBe(false)
    expect(access.forget("556")).toBe(false)
    expect(access.forget("nobody")).toBe(false)

    expect(access.getUser("42")?.status).toBe("admin")
    expect(access.getUser("556")?.accessCode).toBe(waiting!)
  })

  test("forgetBefore: drops the people let in over that messenger before that time, and leaves the rest", () => {
    const users = {
      early: { userId: "early", status: "active", channel: "telegram", activatedAt: 100, createdAt: 1 },
      late: { userId: "late", status: "active", channel: "telegram", activatedAt: 300, createdAt: 1 },
      unnoted: { userId: "unnoted", status: "active", activatedAt: 100, createdAt: 1 },
      elsewhere: { userId: "elsewhere", status: "active", channel: "slack", activatedAt: 100, createdAt: 1 },
      waiting: { userId: "waiting", status: "pending", channel: "telegram", accessCode: "0A0A0A", codeAt: 100, createdAt: 1 },
      "42": { userId: "42", status: "admin", createdAt: 1 },
    }
    const { access, file } = door({ adminIds: ["42"], store: { users } })

    expect(access.forgetBefore("telegram", 200)).toBe(1)

    expect(Object.keys(file().users).sort()).toEqual(["42", "elsewhere", "late", "unnoted", "waiting"])
    expect(access.forgetBefore("telegram", 200)).toBe(0)
  })

  test("forgetBefore: a past time takes the same people however often it is applied, and notes nothing in the store", () => {
    at(0)
    const { access, file } = door()
    access.approve(access.registerPending("555", dm).accessCode!)
    at(2 * MIN)
    access.approve(access.registerPending("556", dm).accessCode!)

    expect(access.forgetBefore("telegram", T0 + MIN, `${T0 + MIN}`)).toBe(1)
    expect(access.forgetBefore("telegram", T0 + MIN, `${T0 + MIN}`)).toBe(0)

    expect(access.isAllowed("556")).toBe(true)
    expect("forgetBeforeApplied" in file()).toBe(false)
  })

  test("forgetBefore: a time still to come, or a value that is no time, is applied once per value written, and whoever is let in afterwards stays", () => {
    const WEEK = 7 * 24 * HOUR
    for (const [before, written] of [[Infinity, `"not a time"`], [T0 + WEEK, `${T0 + WEEK}`]] as const) {
      at(0)
      const { access, file } = door()
      access.approve(access.registerPending("555", dm).accessCode!)

      expect(access.forgetBefore("telegram", before, written)).toBe(1)
      expect(access.isAllowed("555")).toBe(false)

      at(MIN)
      access.confirmOwn(access.registerPending("555", dm).accessCode!, "user-b")
      at(2 * MIN)
      expect(access.forgetBefore("telegram", before, written)).toBe(0)
      // Nor once that time has come: it was applied when it was first read.
      at(WEEK + HOUR)
      expect(access.forgetBefore("telegram", before, written)).toBe(0)
      expect(access.isAllowed("555")).toBe(true)
      expect(file().forgetBeforeApplied).toEqual({ telegram: written })

      // Another value is another disconnect.
      expect(access.forgetBefore("telegram", Infinity, `"some other value"`)).toBe(1)
      expect(access.isAllowed("555")).toBe(false)
    }
  })

  test("admission: under a rule that asks for a code a chat did not pass as anybody, and the account that confirmed it is named", () => {
    const { access } = door()
    access.confirmOwn(access.registerPending("555", dm).accessCode!, "user-b")
    access.approve(access.registerPending("556", dm).accessCode!)

    expect(access.admission("555")).toEqual({ open: false, by: "user-b" })
    expect(access.admission("556")).toEqual({ open: false })
  })

  test("admission: under a rule that answers everyone, a chat nobody let in passed only because of the rule", () => {
    for (const name of ["public", "open"] as const) {
      const { access } = door({ store: { users: {}, strategyOverride: { name } } })
      expect(access.admission("555")).toEqual({ open: true })
    }
  })

  test("admission: a chat let in before the rule was opened did not pass because of it", () => {
    const { access } = door()
    access.confirmOwn(access.registerPending("555", dm).accessCode!, "user-b")
    access.approve(access.registerPending("556", dm).accessCode!)
    const waiting = access.registerPending("557", dm)

    access.setStrategy("public")

    expect(access.admission("555")).toEqual({ open: false, by: "user-b" })
    expect(access.admission("556")).toEqual({ open: false })
    expect(access.admission(waiting.userId)).toEqual({ open: true })
  })
})

/**
 * Compatibility (b): the file as 0.47.0 left it, and as Ranch writes it (the
 * agent's creator as an active record under their console id, RANCH-68, and
 * `strategyOverride`, RANCH-126). None of its records has the new notes.
 */
describe("a store written by 0.47.0 or by Ranch", () => {
  const store = () => ({
    users: {
      admin: { userId: "admin", status: "admin", createdAt: 1 },
      "user-creator": { userId: "user-creator", status: "active", createdAt: 2, activatedAt: 2 },
      "111": { userId: "111", status: "active", accessCode: "0A1B2C", createdAt: 3, activatedAt: 4 },
      "222": { userId: "222", status: "pending", accessCode: "3D4E5F", createdAt: 5, seenIn: "a key of a later version" },
    },
    strategyOverride: { name: "approval" },
    writtenBy: { ranch: "0.3.236" },
  })

  test("the people let in stay let in, no account is named for them, and a disconnect does not forget them", () => {
    const { access, file } = door({ adminIds: ["admin"], store: store() })

    expect(access.isAllowed("user-creator")).toBe(true)
    expect(access.isAllowed("111")).toBe(true)
    expect(access.isAllowed("222")).toBe(false)
    expect(access.admission("111")).toEqual({ open: false })
    expect(access.forgetBefore("telegram", Date.now())).toBe(0)
    expect(file()).toEqual(store())
  })

  test("a waiting code is still a bot administrator's to accept, at any age, and nobody else's", () => {
    const { access } = door({ adminIds: ["admin"], store: store() })

    expect(access.confirmOwn("3D4E5F", "user-b")).toBeUndefined()
    expect(access.approve("3D4E5F")).toMatchObject({ userId: "222", status: "active" })
    expect(access.isAllowed("222")).toBe(true)
  })

  test("a key this code does not know is kept when the file is rewritten", () => {
    const { access, file } = door({ adminIds: ["admin"], store: store() })

    access.approve("3D4E5F")
    access.registerPending("555", dm)

    expect(file().writtenBy).toEqual({ ranch: "0.3.236" })
    expect(file().strategyOverride).toEqual({ name: "approval" })
    expect(file().users["222"].seenIn).toBe("a key of a later version")
    expect(file().users["user-creator"]).toEqual(store().users["user-creator"])
  })

  test("its waiting chat's next message gets a code noted for that chat, which the person can then confirm", () => {
    const { access, file } = door({ adminIds: ["admin"], store: store() })

    const next = access.registerPending("222", dm)

    expect(next.accessCode).not.toBe("3D4E5F")
    expect(file().users["222"]).toMatchObject({ channel: "telegram", private: true, createdAt: 5, seenIn: "a key of a later version" })
    expect(access.approve("3D4E5F")).toBeUndefined()
    expect(access.confirmOwn(next.accessCode!, "user-b")?.userId).toBe("222")
  })

  test("the rule Ranch wrote is the rule", () => {
    const { access } = door({ store: { ...store(), strategyOverride: { name: "public" } } })

    expect(access.isAllowed("a-stranger")).toBe(true)
    expect(access.admission("a-stranger")).toEqual({ open: true })
  })
})
