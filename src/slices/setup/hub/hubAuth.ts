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
 * goes with the agent's token and their acting token.
 *
 * shortcut: a turn with no acting token (a messenger sender, a share
 * visitor) goes with the key alone, as before, because Ranch refuses the
 * agent's token without a person's proof on these routes and such people
 * would lose browser sign-in. Upgrade when Ranch decides what proves them;
 * it must happen before Ranch stops taking the key alone.
 */
export function hubHeadersFor(key: string, actor: IActor | undefined): Record<string, string> {
  const own = hubHeaders(key)
  if (actor?.kind !== "person" || !own.authorization) return { "x-bridle-api-key": key }
  return { ...own, [ACTING_TOKEN_HEADER]: actor.token }
}

/** The socket handshake: the same two proofs, as the hub reads them. */
export function hubHandshake(apiKey: string, agentId: string): { apiKey: string; agentId: string; token?: string } {
  const token = agentToken()
  return { apiKey, agentId, ...(token ? { token } : {}) }
}
