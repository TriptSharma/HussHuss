// The bridge between the window process and the UI. Types only, so both sides can import it.
import type { AgentEvent, AgentStatus } from '../core/agent/interface'

/** One agent event with the status `AgentStatusTracker` derived after it. */
export interface Entry {
  event: AgentEvent
  status: AgentStatus
}

/** `backlog` (every entry so far) arrives first on each attach, then one `entry` per event. */
export type Update = { backlog: Entry[] } | { entry: Entry }

export interface HussHussAPI {
  /** Starts the updates; returns the unsubscribe. */
  attach(listener: (update: Update) => void): () => void
  send(text: string): Promise<void>
  interrupt(): Promise<void>
}
