import { describe, expect, test } from "bun:test"
import { CommandService } from "./command.service"

/**
 * The start command (RANCH-128; ranch
 * `specs/055-agent-connections/contracts/runtime.md` §4 and §7). The door
 * comes before commands, so whoever reaches one is answered: the command
 * greets, in English, and hands out no code of its own.
 */
describe("CommandService — /start", () => {
  test("greets whoever is answered, and asks the access list nothing", async () => {
    const sent: string[] = []
    const commands = new CommandService({
      access: new Proxy({}, { get: (_t, name) => () => { throw new Error(`access.${String(name)} was asked`) } }),
    } as never)

    const result = await commands.handle(
      { from: "555", channel: "telegram", sessionId: "s", text: "/start" },
      async (text) => { sent.push(text) },
    )

    expect(result).toEqual({ handled: true })
    expect(sent).toEqual(["Hi. Write a message to begin; /help lists the commands."])
  })
})
