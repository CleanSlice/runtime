import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright"
import { publicBrowserArgs } from "../../../../setup/egress/publicNet"
import type { Tool, ToolContext } from "../../domain/tool.types"
import { BrowserTool } from "./browser/browser.repository"
import { PlaywrightTool } from "./browser/playwright.repository"
import { BrowserScreenshotTool } from "./browser/screenshot.repository"
import { HttpTool } from "./http/http.repository"
import { ImageAnalyzeTool } from "./image/image.repository"
import { PdfAnalyzeTool } from "./image/pdf.repository"
import { WebFetchTool } from "./websearch/webfetch.repository"

/** Every tool that opens an address a model gives opens public ones only (RANCH-144). */
let hits = 0
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { hits++; return new Response("PAGE", { headers: { "content-type": "text/plain" } }) } })
const agentDir = mkdtempSync(join(tmpdir(), "public-addresses-"))
const ctx = { from: "visitor", agentDir, isAdmin: false } as unknown as ToolContext

const fetching: Tool[] = [HttpTool, WebFetchTool, PdfAnalyzeTool, ImageAnalyzeTool]
const browsing: Tool[] = [BrowserTool, BrowserScreenshotTool, PlaywrightTool]
const paramsOf = (tool: Tool, url: string) => (tool === PlaywrightTool ? { actions: [{ kind: "navigate", url }] } : { url })

/** What the model reads: some tools throw, some answer `{ error }`. */
async function errorOf(tool: Tool, url: string, as = ctx): Promise<string> {
  try {
    return String(((await tool.execute(paramsOf(tool, url), as)) as { error?: string }).error)
  } catch (err) {
    return String(err)
  }
}

const token = process.env.CLAUDE_CODE_OAUTH_TOKEN
beforeAll(() => { process.env.CLAUDE_CODE_OAUTH_TOKEN = "made-up" })
afterEach(() => { hits = 0; delete process.env.TOOL_INTERNAL_HOSTS })
afterAll(() => {
  if (token === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = token
  server.stop(true)
  rmSync(agentDir, { recursive: true, force: true })
})

describe("tools that fetch", () => {
  test.each(fetching.map((t) => [t.name, t] as const))("%s opens no address of the network it runs in", async (_name, tool) => {
    expect(await errorOf(tool, `http://127.0.0.1:${server.port}/a.pdf`)).toContain("not a public address")
    expect(hits).toBe(0)
  })

  test.each([HttpTool, WebFetchTool, PdfAnalyzeTool].map((t) => [t.name, t] as const))("%s opens web addresses only", async (_name, tool) => {
    expect(await errorOf(tool, "file:///etc/hosts.pdf")).toContain("http:// or https://")
  })

  test("a host the operator lists is opened", async () => {
    process.env.TOOL_INTERNAL_HOSTS = "localhost"
    const url = `http://localhost:${server.port}/`
    expect(await HttpTool.execute({ url }, ctx)).toEqual({ status: 200, body: "PAGE" })
    expect(await WebFetchTool.execute({ url }, ctx)).toMatchObject({ content: "PAGE" })
  })

  test("a local image is for an administrator", async () => {
    const path = join(agentDir, "missing.png")
    expect(await errorOf(ImageAnalyzeTool, path)).toContain("Only an administrator")
    expect(await errorOf(ImageAnalyzeTool, path, { ...ctx, isAdmin: true })).toContain("ENOENT")
  })
})

describe("tools that start a browser", () => {
  const stopped = () => { throw new Error("stopped by the test") }
  let spawn: ReturnType<typeof spyOn>
  let launch: ReturnType<typeof spyOn>
  beforeEach(() => {
    spawn = spyOn(Bun, "spawn").mockImplementation(stopped as never)
    launch = spyOn(chromium, "launch").mockResolvedValue({ on() {}, close: async () => {}, newPage: stopped, newContext: stopped } as never)
  })
  afterEach(() => { spawn.mockRestore(); launch.mockRestore() })

  test.each(browsing.map((t) => [t.name, t] as const))("%s starts none for an address it may not open", async (_name, tool) => {
    expect(await errorOf(tool, `http://127.0.0.1:${server.port}/`)).toContain("not a public address")
    for (const url of ["file:///etc/hosts", "view-source:file:///etc/hosts", "--user-data-dir=/tmp"]) {
      expect(await errorOf(tool, url)).toContain("http:// or https://")
    }
    expect([spawn, launch].map((s) => s.mock.calls.length)).toEqual([0, 0])
  })

  test("each is started with the arguments that keep it to public addresses", async () => {
    process.env.TOOL_INTERNAL_HOSTS = "localhost"
    const wanted = expect.arrayContaining(await publicBrowserArgs())
    expect(await errorOf(BrowserTool, "HTTP://localhost")).toContain("stopped by the test")
    expect(spawn.mock.calls.at(-1)![0]).toEqual(wanted)
    // As it was checked, not as it was written.
    expect(spawn.mock.calls.at(-1)![0].at(-1)).toBe("http://localhost/")
    for (const tool of [BrowserScreenshotTool, PlaywrightTool]) {
      launch.mockClear()
      expect(await errorOf(tool, "http://localhost/")).toContain("stopped by the test")
      expect(launch.mock.calls.at(-1)![0]).toMatchObject({ args: wanted })
    }
  })
})
