export interface IActivity {
  taskId: string
  label: string
  userId: string
  channel: string
  text: string
  startedAt: number
  lastStep: string
  /** The turn was a stranger's (RANCH-148, `turnIsStranger`). A record from before the change does not say. */
  isStranger?: boolean
}

export interface IRecoveryContext {
  channel: string
  userId: string
  /** System-role instruction injected back into the agent so it silently resumes the interrupted task. */
  instruction: string
  /** As the record says; see `IActivity.isStranger`. */
  isStranger?: boolean
}
