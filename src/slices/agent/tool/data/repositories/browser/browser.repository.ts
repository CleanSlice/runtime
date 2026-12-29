import { z } from "zod"
import type { Tool, ToolContext } from "../../../domain/tool.types"
import { fetchedPageSource } from "../websearch/pageSource"
import { checkPublicUrl, publicBrowserArgs } from "../../../../../setup/egress/publicNet"

const schema = z.object({
  url: z.string().describe("Full address (https://…) to fetch and extract text from"),
  selector: z.string().optional().describe("Optional CSS selector to extract specific element"),
})

export const BrowserTool: Tool = {
  name: "browser",

  effect: "read",
  description: "Fetch a web page and extract its text content. Use for reading web pages, checking websites, scraping data.",
  schema,
  // The page that was read is the one source of this call (CLEAN-138).
  sources: fetchedPageSource,
  async execute(params: unknown, ctx: ToolContext): Promise<unknown> {
    const { url, selector } = schema.parse(params)

    const address = await checkPublicUrl(url)

    const proc = Bun.spawn([
      "chromium-browser",
      "--headless",
      "--no-sandbox",
      "--disable-gpu",
      ...await publicBrowserArgs(),
      "--dump-dom",
      address,
    ], {
      stdout: "pipe",
      stderr: "pipe",
    })

    const [html, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])

    await proc.exited

    // Extract text from HTML (simple approach)
    const text = html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, ctx.agentConfig?.tools.browser.outputLimit ?? 5000)

    return {
      url,
      text,
      length: text.length,
      error: stderr.slice(0, 200) || undefined,
    }
  },
}
