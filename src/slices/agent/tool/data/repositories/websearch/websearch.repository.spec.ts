import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { ToolContext } from "../../../domain/tool.types"
import { WebSearchTool } from "./websearch.repository"

const before = process.env.BRAVE_API_KEY
afterEach(() => {
  mock.restore()
  if (before === undefined) delete process.env.BRAVE_API_KEY
  else process.env.BRAVE_API_KEY = before
})

test("web_search asks with the key of the installation, and says so when there is none", async () => {
  const asked = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ web: { results: [] } })) as never)
  process.env.BRAVE_API_KEY = "made-up-key"
  expect(await WebSearchTool.execute({ query: "bread" }, {} as ToolContext)).toEqual([])
  expect(new Headers(asked.mock.calls[0]![1]!.headers).get("x-subscription-token")).toBe("made-up-key")

  delete process.env.BRAVE_API_KEY
  expect(await WebSearchTool.execute({ query: "bread" }, {} as ToolContext)).toEqual({ error: expect.stringContaining("not set up") })
  expect(asked).toHaveBeenCalledTimes(1)
})
