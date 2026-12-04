// The bridge between the window process and the UI. Types only, so both sides can import it.
import type { AgentKind, Answer, RequestID } from '../core/agent/interface'
import type { AgentInfo, Entry } from '../core/ui-protocol'

export type { AgentInfo, Entry }

/** `backlog` (every entry so far) arrives first on each watch, then one `entry` per event. */
export type Update = { backlog: Entry[] } | { entry: Entry }

export interface HussHussAPI {
  /** The agent list now and on every change; returns the unsubscribe. */
  onAgents(listener: (agents: AgentInfo[]) => void): () => void
  /** The agent kinds "New chat" offers. */
  kinds(): Promise<AgentKind[]>
  /** Asks for a folder and starts an agent there; undefined when cancelled. */
  newChat(kind: AgentKind): Promise<AgentInfo | undefined>
  /** The agent's updates: its backlog first, then each event; returns the unsubscribe. */
  watch(agent: string, listener: (update: Update) => void): () => void
  send(agent: string, text: string): Promise<void>
  respond(agent: string, request: RequestID, answer: Answer): Promise<void>
  interrupt(agent: string): Promise<void>
  stop(agent: string): Promise<void>
}
