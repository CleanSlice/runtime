import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { ApproveUserTool } from "./approve.repository"
import { AccessModule } from "../../../../../bot/access/access.module"
import type { ToolContext } from "../../../domain/tool.types"

/**
 * The agent's own tool accepts a code for a bot administrator (RANCH-128;
 * ranch `specs/055-agent-connections/contracts/runtime.md` §3 and §7). It
 * promised that the person would be told and told nobody.
 */
function stand(store?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "approve-"))
  if (store) {
    mkdirSync(join(dir, "data"), { recursive: true })
    writeFileSync(join(dir, "data", "access.json"), JSON.stringify(store))
  }
  const access = AccessModule.create(dir, ["admin"], {})
  const sent: Array<{ channel: string; to: string; text: string }> = []
  const ctx = {
    sessionId: "s",
    agentDir: dir,
    from: "admin",
    channel: "bridle",
    isAdmin: true,
    access,
    send: async () => {},
    channels: { send: async (channel: string, to: string, text: string) => { sent.push({ channel, to, text }) } },
  } as unknown as ToolContext
  return { access, sent, ctx }
}

describe("approve_user", () => {
  test("the person is told in their own messenger, though the administrator sits in the console", async () => {
    const { access, sent, ctx } = stand()
    const code = access.registerPending("555", { channel: "telegram", private: true }).accessCode!

    const result = await ApproveUserTool.execute({ code: code.toLowerCase() }, ctx)

    expect(result).toMatchObject({ success: true, userId: "555" })
    expect(sent).toEqual([{ channel: "telegram", to: "555", text: "You have been let in. Write your message." }])
    expect(access.getUser("555")).toMatchObject({ status: "active", channel: "telegram" })
    expect(access.getUser("555")!.by).toBeUndefined()
  })

  test("a record from before the messenger was noted is let in and told nothing, as it was", async () => {
    const { access, sent, ctx } = stand({ users: { "555": { userId: "555", status: "pending", accessCode: "3D4E5F", createdAt: 5 } } })

    expect(await ApproveUserTool.execute({ code: "3D4E5F" }, ctx)).toMatchObject({ success: true, userId: "555" })

    expect(sent).toEqual([])
    expect(access.isAllowed("555")).toBe(true)
  })

  test("a code nobody waits with lets nobody in and tells nobody", async () => {
    const { sent, ctx } = stand()

    expect(await ApproveUserTool.execute({ code: "0A0A0A" }, ctx)).toHaveProperty("error")
    expect(sent).toEqual([])
  })
})
