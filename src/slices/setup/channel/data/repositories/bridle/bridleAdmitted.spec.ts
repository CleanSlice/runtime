import { afterEach, describe, expect, test } from "bun:test"
import type { Socket } from "socket.io-client"
import { BridleRepository } from "./bridle.repository"
import type { Message } from "../../../domain/channel.types"

/**
 * The hub's word that a share link was just checked, read off the wire
 * (RANCH-148). Without it every visitor with a link is asked for an access
 * code, so the listener itself is driven here, with no hub behind it.
 */
describe("BridleRepository — a visitor the hub let in", () => {
  let socket: Socket | undefined
  afterEach(() => { socket?.disconnect() })

  async function receive(extra: Record<string, unknown>): Promise<Message> {
    const repo = new BridleRepository("http://127.0.0.1:9")
    const got = new Promise<Message>((resolve) => repo.onMessage(async (msg) => resolve(msg)))
    const inner = repo as unknown as { connect(): void; socket: Socket }
    inner.connect()
    socket = inner.socket
    for (const listener of socket.listeners("message")) listener({ clientId: "share-7", text: "hello", ...extra })
    return got
  }

  test("is marked on the message", async () => {
    expect((await receive({ admitted: true })).admitted).toBe(true)
  })

  test("nothing but `true` marks anybody", async () => {
    for (const extra of [{}, { admitted: false }, { admitted: "true" }, { admitted: 1 }, { kind: "share" }]) {
      expect((await receive(extra)).admitted).toBeUndefined()
    }
  })
})
