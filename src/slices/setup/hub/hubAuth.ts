import type { IActor } from "../mcp/domain/actor"

/**
 * What a call to the Ranch hub carries (RANCH-79).
 *
 * `x-bridle-api-key` is one key for every agent of the installation: it says
 * "a runtime of this installation" and nothing more. The agent's own token
 * (`RANCH_API_TOKEN`, minted at every deploy) says which agent, and Ranch
 * then holds the call to that agent. A call made for a person also carries
 * the acting token the hub sent with that person's message, unchanged.
 */
export const ACTING_TOKEN_HEADER = "x-ranch-acting-token"

function agentToken(): string | undefined {
  return process.env.RANCH_API_TOKEN || undefined
}

/** A call the agent makes for itself: the key and the agent's own token. */
export function hubHeaders(key: string): Record<string, string> {
  const token = agentToken()
  return { "x-bridle-api-key": key, ...(token ? { authorization: `Bearer ${token}` } : {}) }
}

/**
 * A call made for whoever the turn belongs to. A person the hub vouched for
 * goes with the agent's token and their acting token. A turn nobody signed
 * in for (a messenger sender, a share visitor) goes with the agent's token
 * alone: Ranch keeps what is theirs under the name they came with, and
 * takes nothing on the key alone (RANCH-91).
 */
export function hubHeadersFor(key: string, actor: IActor | undefined): Record<string, string> {
  const own = hubHeaders(key)
  if (actor?.kind !== "person" || !own.authorization) return own
  return { ...own, [ACTING_TOKEN_HEADER]: actor.token }
}

/**
 * The socket handshake: the same two proofs, as the hub reads them, and what
 * this runtime can do (RANCH-128). `messenger_access` promises sections 2 to
 * 7 of ranch `specs/055-agent-connections/contracts/runtime.md`; a hub that
 * does not know the field does not read it. It is said only with the agent's
 * own token: on the hub key alone this runtime honours neither the hub's
 * answer nor `channels_saved`, so it promises nothing there.
 */
export function hubHandshake(
  apiKey: string,
  agentId: string,
): { apiKey: string; agentId: string; token?: string; capabilities?: string[] } {
  const token = agentToken()
  return { apiKey, agentId, ...(token ? { token, capabilities: ["messenger_access"] } : {}) }
}
