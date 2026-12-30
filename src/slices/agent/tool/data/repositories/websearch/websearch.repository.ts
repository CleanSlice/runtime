import { z } from "zod"
import type { Tool, ToolContext } from "../../../domain/tool.types"
import type { ISource } from "../../../../../runtime/loop/domain/loop.types"

const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search"

const schema = z.object({
  query: z.string().describe("Search query"),
  count: z.number().optional().default(5).describe("Number of results to return"),
})

export const WebSearchTool: Tool = {
  name: "web_search",

  effect: "read",
  description: "Search the web using Brave Search and return results",
  schema,
  // The query is model-authored conversation context — same trust level as
  // the reasoning prose we already show; truncate to keep the row short.
  stepLabel(params: unknown): string | undefined {
    const p = schema.safeParse(params)
    if (!p.success) return undefined
    const q = p.data.query.trim()
    if (!q) return undefined
    return `Search "${q.length > 50 ? `${q.slice(0, 50)}…` : q}"`
  },
  // Every hit is a page the model may go on to cite (CLEAN-138). Title and
  // url only — the description is for the model, not for the reader's list.
  sources(_params: unknown, result: unknown): ISource[] {
    if (!Array.isArray(result)) return []
    const out: ISource[] = []
    for (let i = 0; i < result.length; i++) {
      const hit = result[i] as { title?: unknown; url?: unknown } | null
      if (!hit || typeof hit.url !== "string" || !/^https?:\/\//i.test(hit.url)) continue
      out.push({ kind: "web", url: hit.url, title: typeof hit.title === "string" ? hit.title : null })
    }
    return out
  },
  async execute(params: unknown, _ctx: ToolContext): Promise<unknown> {
    const { query, count } = schema.parse(params)
    const key = process.env.BRAVE_API_KEY
    if (!key) return { error: "Web search is not set up on this installation: an administrator has to add a Brave Search API key" }
    const url = `${BRAVE_SEARCH_URL}?q=${encodeURIComponent(query)}&count=${count}`
    const res = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "X-Subscription-Token": key,
      },
    })
    if (!res.ok) {
      return { error: `Brave Search API error: ${res.status} ${res.statusText}` }
    }
    const data = await res.json() as { web?: { results?: Array<{ title: string; url: string; description: string }> } }
    const results = data?.web?.results ?? []
    return results.map(r => ({
      title: r.title,
      url: r.url,
      description: r.description,
    }))
  },
}
