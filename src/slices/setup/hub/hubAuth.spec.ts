import { afterEach, describe, expect, it } from "bun:test"
import { ACTING_TOKEN_HEADER, hubHandshake, hubHeaders, hubHeadersFor } from "./hubAuth"

const had = process.env.RANCH_API_TOKEN
afterEach(() => {
  if (had === undefined) delete process.env.RANCH_API_TOKEN
  else process.env.RANCH_API_TOKEN = had
})

describe("what a call to the hub carries", () => {
  it("sends the agent's own token beside the key", () => {
    process.env.RANCH_API_TOKEN = "agent-token"
    expect(hubHeaders("key")).toEqual({ "x-bridle-api-key": "key", authorization: "Bearer agent-token" })
    expect(hubHandshake("key", "agent-1")).toEqual({
      apiKey: "key",
      agentId: "agent-1",
      token: "agent-token",
      capabilities: ["messenger_access"],
    })
  })

  it("sends the key alone where the pod was given no token, and promises nothing: what the hub would say back is not honoured there", () => {
    delete process.env.RANCH_API_TOKEN
    expect(hubHeaders("key")).toEqual({ "x-bridle-api-key": "key" })
    expect(hubHandshake("key", "agent-1")).toEqual({ apiKey: "key", agentId: "agent-1" })
  })

  it("sends a person's acting token with the agent's token, never without it", () => {
    process.env.RANCH_API_TOKEN = "agent-token"
    expect(hubHeadersFor("key", { kind: "person", token: "acting" })).toEqual({
      "x-bridle-api-key": "key",
      authorization: "Bearer agent-token",
      [ACTING_TOKEN_HEADER]: "acting",
    })
  })

  it("a turn nobody signed in for goes with the agent's token and no acting token", () => {
    process.env.RANCH_API_TOKEN = "agent-token"
    for (const actor of [undefined, { kind: "guest" } as const, { kind: "trusted", via: "internal" } as const]) {
      expect(hubHeadersFor("key", actor)).toEqual({ "x-bridle-api-key": "key", authorization: "Bearer agent-token" })
    }
  })
})
