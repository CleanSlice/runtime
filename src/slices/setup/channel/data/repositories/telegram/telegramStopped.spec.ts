import { afterEach, expect, test } from "bun:test"
import { mkdtempSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { TelegramRepository } from "./telegram.repository"
import { loadTelegramFile, saveTelegramFile } from "./telegramFile"

/**
 * A bot that was stopped delivers nothing more (RANCH-128). A console
 * disconnects or replaces it while its long poll, up to 30 s, is still open:
 * what that poll brings is the removed bot's, and the people a disconnect
 * forgot must not be answered, or given a code, through it.
 */

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

test("the batch of a poll that was open when the bot was stopped is not delivered, and none of its groups is written into the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-stopped-"))
  await saveTelegramFile(dir, { botToken: "111:old" })
  let answer!: (res: Response) => void
  let polls = 0
  const opened = new Promise<void>((open) => {
    // Nothing here may leave the machine: Telegram is played.
    globalThis.fetch = (async (url: unknown) => {
      if (!String(url).includes("/getUpdates")) return new Response(JSON.stringify({ ok: false }))
      polls++
      open()
      return new Promise<Response>((resolve) => { answer = resolve })
    }) as unknown as typeof fetch
  })
  const bot = new TelegramRepository("111:old", dir)
  const delivered: string[] = []
  bot.onMessage(async (msg) => { delivered.push(msg.text) })
  await bot.start()
  await opened

  await bot.stop()
  // The console's save: the bot is removed.
  await saveTelegramFile(dir, { removed: true })
  answer(new Response(JSON.stringify({
    ok: true,
    result: [
      { update_id: 1, my_chat_member: { chat: { id: -100, type: "group", title: "Team" }, date: 1, new_chat_member: { status: "member" } } },
      { update_id: 2, message: { message_id: 1, date: 1, text: "hello", chat: { id: 555, type: "private" }, from: { id: 555 } } },
    ],
  })))
  await new Promise((resolve) => setTimeout(resolve, 30))

  expect(delivered).toEqual([])
  expect(await loadTelegramFile(dir)).toEqual({ removed: true })
  expect(polls).toBe(1)
})
