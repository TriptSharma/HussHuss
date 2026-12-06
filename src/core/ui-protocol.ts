import type { AgentEvent, AgentKind, AgentStatus, Answer, Capability, RequestID } from './agent/interface'

// The UI protocol between the app window and agentd (DESIGN.md §3.1): one JSON object per line over
// a Unix socket. The window sends requests; agentd replies to each and pushes agent changes.

export interface AgentInfo {
  id: string
  name: string
  kind: AgentKind
  workingDirectory: string
  status: AgentStatus
  capabilities: Capability[]
  /** The agent that started this one with `spawn_agent`. */
  parent?: string
  /** Set when the agent runs in tmux: the command that opens its window in a terminal. The raw terminal view needs it too. */
  attachCommand?: string
  /** A main agent's session branch, which `mergeSession` merges into your checkout. */
  sessionBranch?: string
}

/** A project's setup script ('' for none), and the project folder it belongs to. */
export interface SetupScript {
  project: string
  script: string
}

/** One agent event with the status `AgentStatusTracker` derived after it. */
export interface Entry {
  event: AgentEvent
  status: AgentStatus
  /** On a `requestResolved` answered through HussHuss: the answer given. */
  answer?: Answer
}

export type UiCall =
  /** Resolves with agentd's build stamp, so the app can replace an agentd left over from an older build. */
  | { type: 'hello' }
  | { type: 'launch'; kind: AgentKind; name: string; workingDirectory: string; readOnly?: boolean }
  | { type: 'send'; agent: string; text: string }
  | { type: 'respond'; agent: string; request: RequestID; answer: Answer }
  | { type: 'interrupt'; agent: string }
  | { type: 'stop'; agent: string }
  /** Starts a new process for an ended agent's stored session, with the same id and history. Resolves with its AgentInfo. */
  | { type: 'resume'; agent: string }
  /** Merges a main agent's session branch into what is checked out in its project folder. Resolves with what happened, as a sentence. */
  | { type: 'mergeSession'; agent: string }
  /** The setup script of the agent's project, which runs in each new worktree. Resolves with a `SetupScript`. */
  | { type: 'setupScript'; agent: string }
  | { type: 'setSetupScript'; agent: string; script: string }
  /** Pushes the agent's `backlog`, then each later `entry`, to this connection. */
  | { type: 'watch'; agent: string }
  /** Streams the agent's tmux pane to this connection as `terminal` pushes, starting with the screen as it is. */
  | { type: 'openTerminal'; agent: string; cols: number; rows: number }
  /** Keys typed in the raw terminal. */
  | { type: 'terminalInput'; agent: string; data: string }
  | { type: 'resizeTerminal'; agent: string; cols: number; rows: number }
  | { type: 'closeTerminal'; agent: string }
  /** Exits agentd. Its agents keep running in tmux, and the next agentd reattaches them. */
  | { type: 'quit' }

export type UiRequest = UiCall & { id: number }

export type UiPush =
  | { type: 'reply'; id: number; result?: unknown; error?: { code: string; message: string } }
  /** Sent on connect and whenever an agent is added or changes status. */
  | { type: 'agents'; agents: AgentInfo[] }
  /** Every entry so far, in order with the `entry` pushes: a reply could arrive after a later entry. */
  | { type: 'backlog'; agent: string; entries: Entry[] }
  | { type: 'entry'; agent: string; entry: Entry }
  /** Bytes for the raw terminal, base64-encoded. */
  | { type: 'terminal'; agent: string; data: string }
