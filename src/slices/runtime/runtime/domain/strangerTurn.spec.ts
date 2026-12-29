import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { z } from "zod"
import { RuntimeService } from "./runtime.service"
import { AgentRuntime } from "../runtime.module"
import { AgentModule } from "../../../agent/agent/agent.module"
import type { Tool } from "../../../agent/tool"
import type { ILoopContext } from "../../loop/domain/loop.types"
import { buildMessage, type Message } from "../../../setup/channel/domain/channel.types"

/**
 * The turn of somebody only a share link let in (RANCH-148). The access code
 * used to keep strangers out of an agent; now that the link lets them in, the
 * turn itself has to be fit for one. Everybody the agent knows, and everybody
 * on an agent that is open to all, keeps the turn they had.
 */

const tool = (name: string, extra: Partial<Tool> = {}): Tool =>
  ({ name, description: name, schema: z.any(), execute: async () => null, ...extra })

const REGISTRY = [
  tool("exec", { adminOnly: true }), tool("http"), tool("browser"), tool("browser_play"), tool("web_fetch"),
  tool("web_search"), tool("secret_get"), tool("session_secrets"), tool("channel_list"), tool("agent_status"),
  tool("render_form"), tool("skill_load"), tool("tool_describe"), tool("Ranch__query_knowledge"),
]
const FOR_A_STRANGER = ["web_search", "render_form", "skill_load", "tool_describe", "Ranch__query_knowledge"]
const FOR_A_GUEST = REGISTRY.filter((t) => t.name !== "exec").map((t) => t.name)

function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "stranger-turn-"))
  writeFileSync(join(dir, "SOUL.md"), "You help the visitors of a bakery.")
  writeFileSync(join(dir, "USER.md"), "The owner is called Robin.")
  writeFileSync(join(dir, "MEMORY.md"), "Robin's phone ends in 42.")
  writeFileSync(join(dir, "HEARTBEAT.md"), "Check Robin's calendar.")
  return dir
}

/** One turn through the real service and the real prompt builder; the model and the stores are recorded. */
async function turn(msg: Message, opts: { allowed?: string[]; isInternal?: boolean; wasStranger?: boolean } = {}) {
  const ran: ILoopContext[] = []
  const notes: boolean[] = []
  const reviewed: Array<[string, unknown]> = []
  const recorded: Array<{ isStranger?: boolean }> = []
  let done: Promise<void> = Promise.resolve()
  const service = new RuntimeService({
    access: {
      isAdmin: (id: string) => id === "admin",
      isAllowed: (id: string) => (opts.allowed ?? []).includes(id),
    },
    tasks: {
      start: (_s: string, _l: string, run: (task: unknown) => Promise<void>) => { done = run({ id: "task-0001" }) },
      inFlight: () => false,
    },
    activity: { set: (a: { isStranger?: boolean }) => { recorded.push(a) }, clear: () => {} },
    skills: {
      nextTurn: () => 1, activeFor: () => [], visibleTo: () => [], summaries: () => [], select: () => undefined,
    },
    session: { append: async () => {}, readForTask: async () => [], touch: () => {} },
    secrets: { list: async () => ["shop:api_key"] },
    memory: {
      readRecentDaily: () => "- a visitor left the address of Sam",
      flushAndCompact: (...args: unknown[]) => { notes.push(args[7] !== false) },
      reviewMemory: (id: string, _llm: unknown, _s: unknown, o: { isStranger?: boolean }) => { reviewed.push([id, o.isStranger]) },
    },
    agent: new AgentModule(agentDir()),
    loop: { service: { lastTurnStats: { wasDelayed: () => false }, run: async (ctx: ILoopContext) => { ran.push(ctx) } } },
    channel: { send: async () => {} },
    llm: {},
    tools: REGISTRY,
    agentDir: ".",
    config: {
      taskLabelLength: 40, message: { maxChars: 1000, maxCharsWithAttachments: 1000 },
      tools: { maxOutputChars: 1000 }, contextBudget: { total: 1000, sections: {} },
      session: { contextBudgetChars: 1000, compactionThreshold: 1, compactionBytesThreshold: 1 },
    },
  } as never)
  service.execute(msg, "s", opts.isInternal ?? false, false, opts.wasStranger)
  await done
  const ctx = ran[0]!
  return { tools: ctx.tools.map((t) => t.name), prompt: ctx.systemPrompt, stranger: ctx.isStranger === true, recorded: recorded[0]!.isStranger, notes, reviewed }
}

const message = (extra: Partial<Message> = {}): Message =>
  buildMessage({ id: "m", text: "what are your hours?", from: "share-7", channel: "bridle", ts: 1, ...extra })

const PRIVATE = ["Robin", "Sam", "shop:api_key"]

describe("a turn of a visitor only their share link let in", () => {
  test("gets the short list of built-in tools and the agent's tool servers", async () => {
    const { tools, stranger } = await turn(message({ admitted: true }))
    expect(tools).toEqual(REGISTRY.map((t) => t.name).filter((n) => FOR_A_STRANGER.includes(n)))
    expect(stranger).toBe(true)
  })

  test("reads what the agent is, and nothing it knows of other people", async () => {
    const { prompt } = await turn(message({ admitted: true }))
    expect(prompt).toContain("bakery")
    for (const word of PRIVATE) expect(prompt).not.toContain(word)
  })

  test("leaves nothing in the memory the other conversations read", async () => {
    const { notes, reviewed } = await turn(message({ admitted: true }))
    expect(notes).toEqual([false])
    expect(reviewed).toEqual([["s", true]])
  })

  test("is no different when a crash interrupted it, also when the record does not say whose it was", async () => {
    expect((await turn(message({ admitted: true }))).recorded).toBe(true)
    for (const wasStranger of [true, undefined]) {
      const { tools, prompt } = await turn(message(), { isInternal: true, wasStranger })
      expect(tools).not.toContain("secret_get")
      for (const word of PRIVATE) expect(prompt).not.toContain(word)
    }
  })
})

describe("everybody else keeps the turn they had", () => {
  const cases: Array<[string, Message, string[]]> = [
    ["a visitor the agent's own access list lets in", message({ admitted: true }), ["share-7"]],
    ["a person signed in to Ranch", message({ from: "user-b", acting: { token: "t" } }), []],
    ["another agent's question", message({ from: "peer:c:1", handover: { token: "h" } }), []],
  ]
  for (const [who, msg, allowed] of cases) {
    test(who, async () => {
      const { tools, prompt, stranger, notes, reviewed } = await turn(msg, { allowed })
      expect(tools).toEqual(FOR_A_GUEST)
      expect(stranger).toBe(false)
      for (const word of PRIVATE) expect(prompt).toContain(word)
      expect(notes).toEqual([true])
      expect(reviewed).toEqual([["s", false]])
    })
  }

  test("a signed-in person whose turn a crash interrupted: it carries no token, the record says they were known", async () => {
    expect((await turn(message({ from: "user-b", acting: { token: "t" } }))).recorded).toBe(false)
    const { tools, prompt } = await turn(message({ from: "user-b" }), { isInternal: true, wasStranger: false })
    expect(tools).toEqual(FOR_A_GUEST)
    expect(prompt).toContain("Robin")
  })

  test("the record reaches the resumed turn", () => {
    for (const isStranger of [true, false, undefined]) {
      const ran: unknown[][] = []
      const runtime = {
        activityModule: { recovery: { check: () => ({ userId: "user-b", channel: "bridle", instruction: "go on", isStranger }), clear: () => {} } },
        session: { getOrCreate: () => ({ id: "s" }) },
        runtimeService: { execute: (...args: unknown[]) => { ran.push(args) } },
      }
      ;(AgentRuntime.prototype as unknown as { checkRecovery(): void }).checkRecovery.call(runtime)
      expect(ran.map((args) => args[4])).toEqual([isStranger])
    }
  })

  const administrators: Array<[string, Message]> = [
    ["the owner", message({ from: "admin" })],
    ["an administrator who came without an acting token", message({ from: "adm-1", admin: true })],
  ]
  for (const [who, msg] of administrators) {
    test(who, async () => {
      const { tools, prompt, stranger, notes, reviewed } = await turn(msg)
      expect(tools).toEqual(REGISTRY.map((t) => t.name))
      expect(stranger).toBe(false)
      for (const word of PRIVATE) expect(prompt).toContain(word)
      expect(notes).toEqual([true])
      expect(reviewed).toEqual([["s", false]])
    })
  }
})
