import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import type { Socket } from "socket.io-client"
import { BridleRepository } from "./bridle.repository"

/**
 * What each side says it can do, and what follows on the agent's socket
 * (RANCH-128; ranch `specs/055-agent-connections/contracts/runtime.md` §1,
 * §2 and §6). The listeners themselves are driven here, with no hub behind
 * them: the address is one nothing listens on.
 */

const QUESTION = { channel: "telegram", from: "555", open: false }
const ENV_KEYS = ["RANCH_API_TOKEN", "BRIDLE_API_KEY", "BRIDLE_AGENT_ID", "BRIDLE_BOT_ID"] as const
const had = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const sockets: Socket[] = []

beforeEach(() => {
  process.env.RANCH_API_TOKEN = "agent-token"
  process.env.BRIDLE_API_KEY = "hub-key"
  process.env.BRIDLE_AGENT_ID = "agent-1"
  delete process.env.BRIDLE_BOT_ID
})

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.disconnect()
  jest.useRealTimers()
  for (const k of ENV_KEYS) {
    if (had[k] === undefined) delete process.env[k]
    else process.env[k] = had[k]
  }
})

/** A socket of the repository, what it asked the hub, and the hub's side of it. */
function connect(repo = new BridleRepository("http://127.0.0.1:9")) {
  const inner = repo as unknown as { connect(): void; socket: Socket }
  inner.connect()
  const socket = inner.socket
  sockets.push(socket)
  const asked: unknown[] = []
  /** What the hub answers a question with; undefined is a hub that says nothing. */
  const hub: { answer?: unknown } = {}
  const emit = socket.emit.bind(socket)
  socket.emit = ((event: string, ...args: unknown[]) => {
    if (event !== "messenger_message") return emit(event, ...args)
    asked.push(args[0])
    if (hub.answer === undefined) return emit(event, ...args)
    ;(args[1] as (err: null, answer: unknown) => void)(null, hub.answer)
    return socket
  }) as Socket["emit"]
  const hears = (event: string, data?: unknown) => {
    for (const listener of socket.listeners(event)) listener(data)
  }
  return { repo, socket, asked, hub, hears }
}

const turn = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe("the handshake", () => {
  test("the runtime says messenger_access beside what it already sends", () => {
    const { socket } = connect()
    expect(socket.auth).toEqual({
      apiKey: "hub-key",
      agentId: "agent-1",
      token: "agent-token",
      capabilities: ["messenger_access"],
    })
  })

  test("on the hub key alone it says none: nothing the hub would say back is honoured on such a socket", () => {
    delete process.env.RANCH_API_TOKEN
    const { socket } = connect()
    expect(socket.auth).toEqual({ apiKey: "hub-key", agentId: "agent-1" })
  })
})

describe("what the hub said it can do", () => {
  test("a hub that says nothing promised nothing", () => {
    const { repo, hears } = connect()
    expect(repo.answersMessenger()).toBe(false)

    hears("connect")

    expect(repo.answersMessenger()).toBe(false)
  })

  test("is read from its answer to the handshake, and a name this runtime does not know is no trouble", () => {
    const { repo, hears } = connect()

    hears("connect")
    hears("welcome", { capabilities: ["something_newer", 7, "messenger_message"] })

    expect(repo.answersMessenger()).toBe(true)
  })

  test("an answer that is not a list of names promises nothing", () => {
    const { repo, hears } = connect()
    hears("connect")

    for (const answer of [undefined, null, {}, { capabilities: "messenger_message" }, { capabilities: [["messenger_message"]] }]) {
      hears("welcome", answer)
      expect(repo.answersMessenger()).toBe(false)
    }
  })

  test("is kept while the connection is down, so that an outage is not free use", () => {
    const { repo, hears } = connect()
    hears("connect")
    hears("welcome", { capabilities: ["messenger_message"] })

    hears("disconnect", "transport close")

    expect(repo.answersMessenger()).toBe(true)
  })

  test("after a reconnect it is what the new handshake said: a hub that no longer says it is not asked", () => {
    const { repo, hears } = connect()
    hears("connect")
    hears("welcome", { capabilities: ["messenger_message"] })

    hears("disconnect", "transport close")
    hears("connect")

    expect(repo.answersMessenger()).toBe(false)
  })

  test("a socket that went with the hub key alone is told nothing", () => {
    delete process.env.RANCH_API_TOKEN
    const { repo, hears } = connect()
    let saved = 0
    repo.onChannelsSaved(() => { saved++ })

    hears("connect")
    hears("welcome", { capabilities: ["messenger_message"] })
    hears("channels_saved", {})

    expect(repo.answersMessenger()).toBe(false)
    expect(saved).toBe(0)
  })

  test("what a socket that is no longer the current one hears changes nothing", () => {
    const repo = new BridleRepository("http://127.0.0.1:9")
    const old = connect(repo)
    const current = connect(repo)
    current.hears("connect")

    old.hears("welcome", { capabilities: ["messenger_message"] })

    expect(repo.answersMessenger()).toBe(false)
  })
})

describe("the question about a messenger message", () => {
  test("goes out as messenger_message with an acknowledgement, and `admitted: true` lets the message on", async () => {
    const { repo, asked, hub } = connect()
    hub.answer = { admitted: true }

    expect(await repo.askMessenger({ ...QUESTION, by: "user-b" })).toEqual({ admitted: true })

    expect(asked).toEqual([{ channel: "telegram", from: "555", open: false, by: "user-b" }])
  })

  test("a refusal carries the hub's line as received, and whether the access has ended", async () => {
    const { repo, hub } = connect()

    hub.answer = { admitted: false, line: "Your access to this agent has ended.", ended: true }
    expect(await repo.askMessenger(QUESTION)).toEqual({
      admitted: false,
      line: "Your access to this agent has ended.",
      ended: true,
    })

    hub.answer = { admitted: false, line: "  Come back *tomorrow*.  ", retryAfterMs: 60_000, window: "day" }
    expect(await repo.askMessenger(QUESTION)).toEqual({ admitted: false, line: "  Come back *tomorrow*.  ", ended: false })
  })

  test("only `admitted: true` admits: anything else is a refusal", async () => {
    const { repo, hub } = connect()

    for (const answer of [null, {}, "yes", true, { admitted: "true" }, { admitted: 1 }, { ended: true }]) {
      hub.answer = answer
      expect((await repo.askMessenger(QUESTION)).admitted).toBe(false)
    }
  })

  test("a refusal with no sentence to show has no line, and `ended` counts only as `true`", async () => {
    const { repo, hub } = connect()

    for (const answer of [{ admitted: false }, { admitted: false, line: "" }, { admitted: false, line: 5, ended: "true" }]) {
      hub.answer = answer
      expect(await repo.askMessenger(QUESTION)).toEqual({ admitted: false, ended: false })
    }
  })

  test("no answer in 5 s is a refusal, and the question is taken back so that it is not counted later", async () => {
    jest.useFakeTimers()
    const { repo, socket, asked } = connect()
    let answer: unknown
    void repo.askMessenger(QUESTION).then((a) => { answer = a })
    expect(asked).toEqual([QUESTION])

    jest.advanceTimersByTime(4_999)
    await turn()
    expect(answer).toBeUndefined()

    jest.advanceTimersByTime(1)
    await turn()
    expect(answer).toEqual({ admitted: false, ended: false })
    expect(socket.sendBuffer.filter((p) => (p.data as unknown[])[0] === "messenger_message")).toEqual([])
  })

  /** The acknowledgements the socket waits for, by packet id, and the hub's acknowledgement as it arrives. */
  const waiting = (socket: Socket) => Object.keys((socket as unknown as { acks: Record<string, unknown> }).acks).map(Number)
  const acks = (socket: Socket, id: number, answer: unknown) =>
    (socket as unknown as { onack(packet: { id: number; data: unknown[] }): void }).onack({ id, data: [answer] })

  test("an acknowledgement that arrives after the 5 s changes nothing: the question was answered once, as a refusal", async () => {
    jest.useFakeTimers()
    const { repo, socket } = connect()
    const answers: unknown[] = []
    void repo.askMessenger(QUESTION).then((a) => { answers.push(a) })
    const [id] = waiting(socket)

    jest.advanceTimersByTime(5_000)
    await turn()
    acks(socket, id!, { admitted: true })
    await turn()

    expect(answers).toEqual([{ admitted: false, ended: false }])
    expect(waiting(socket)).toEqual([])
  })

  test("two questions of one chat on their way are each answered by their own acknowledgement", async () => {
    const { repo, socket } = connect()
    const first = repo.askMessenger(QUESTION)
    const second = repo.askMessenger(QUESTION)
    const [a, b] = waiting(socket)

    acks(socket, b!, { admitted: false, line: "Enough for today." })
    acks(socket, a!, { admitted: true })

    expect(await first).toEqual({ admitted: true })
    expect(await second).toEqual({ admitted: false, line: "Enough for today.", ended: false })
  })

  test("a socket that breaks with the question on its way is a refusal at once", async () => {
    jest.useFakeTimers()
    const { repo, socket } = connect()
    let answer: unknown
    void repo.askMessenger(QUESTION).then((a) => { answer = a })
    // The question left: it no longer waits to be sent.
    socket.sendBuffer.length = 0

    ;(socket as unknown as { onclose(reason: string): void }).onclose("transport close")
    await turn()

    expect(answer).toEqual({ admitted: false, ended: false })
  })

  test("a question that had not left when the socket broke is not answered early, and not sent after the reconnect", async () => {
    jest.useFakeTimers()
    const { repo, socket } = connect()
    let answer: unknown
    void repo.askMessenger(QUESTION).then((a) => { answer = a })

    ;(socket as unknown as { onclose(reason: string): void }).onclose("transport close")
    await turn()
    expect(answer).toBeUndefined()

    jest.advanceTimersByTime(5_000)
    await turn()
    expect(answer).toEqual({ admitted: false, ended: false })
    expect(socket.sendBuffer.filter((p) => (p.data as unknown[])[0] === "messenger_message")).toEqual([])
  })
})

describe("channels_saved", () => {
  test("on the agent's current socket runs the handler", () => {
    const { repo, hears } = connect()
    let saved = 0
    repo.onChannelsSaved(() => { saved++ })

    hears("channels_saved", {})

    expect(saved).toBe(1)
  })

  test("on a socket that is not the current one does nothing", async () => {
    const repo = new BridleRepository("http://127.0.0.1:9")
    let saved = 0
    repo.onChannelsSaved(() => { saved++ })
    const old = connect(repo)
    const current = connect(repo)

    old.hears("channels_saved", {})
    expect(saved).toBe(0)

    current.hears("channels_saved", {})
    expect(saved).toBe(1)

    await repo.stop()
    current.hears("channels_saved", {})
    expect(saved).toBe(1)
  })
})
