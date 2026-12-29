export interface ICommandContext {
  from: string
  channel: string
  sessionId: string
  text: string
  /**
   * The sender is an administrator, as the route decided it (CLEAN-236):
   * a configured admin id, or the hub's word for a console Admin whose id
   * no list here names. Absent → the access list is asked about `from`.
   */
  isAdmin?: boolean
  /**
   * Let in without the access strategy: a person signed in to a Ranch console
   * (RANCH-88) or a visitor with a share link (RANCH-148), whom Ranch already
   * let reach this agent. `/start` then greets them instead of handing out an
   * access code.
   */
  admitted?: boolean
}

export interface ICommandResult {
  handled: boolean
  /** Text already sent to user (or null if nothing to send) */
  response?: string
  /** If set, re-route message with this text instead (e.g. /memory → LLM passthrough) */
  passthrough?: string
}
