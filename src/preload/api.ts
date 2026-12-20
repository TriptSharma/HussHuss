// The bridge between the window process and the UI. Types only, so both sides can import it.
import type { AgentKind, Answer, RequestID } from '../core/agent/interface'
import type { AgentInfo, DiscardInfo, Entry, PendingReview, ProjectSettings, SearchHit, Spent, TaskInfo, TeamMessage } from '../core/ui-protocol'

export type { AgentInfo, DiscardInfo, Entry, PendingReview, ProjectSettings, SearchHit, Spent, TaskInfo, TeamMessage }

/** `backlog` (every entry so far) arrives first on each watch, then one `entry` per event. */
export type Update = { backlog: Entry[] } | { entry: Entry }

/** Where a click on a notification takes you (T39): an agent's chat, or the review queue. */
export type OpenTarget = { agent: string } | { review: true }

/** What the app menu's shortcuts ask the window to do (T41). */
export type Command = 'newChat' | 'newCodexChat' | 'switcher' | 'search' | 'stop' | 'fork' | 'tree' | 'terminal'

/** An item of a native pop-up menu; `checked` makes it a checkbox. */
export interface MenuChoice {
  id: string
  label: string
  checked?: boolean
}

export interface HussHussAPI {
  /** The agent list now and on every change; returns the unsubscribe. */
  onAgents(listener: (agents: AgentInfo[]) => void): () => void
  /** A notification was clicked: open its chat or the review queue. One clicked before the window loaded comes on subscribing. */
  onOpen(listener: (target: OpenTarget) => void): () => void
  /** A shortcut from the app menu (T41). */
  onCommand(listener: (command: Command) => void): () => void
  /** Shows a native pop-up menu at the pointer, `null` for a separator; resolves with the chosen item's id, or undefined. */
  menu(items: (MenuChoice | null)[]): Promise<string | undefined>
  /** The agent kinds "New chat" offers. */
  kinds(): Promise<{ kind: AgentKind; label: string }[]>
  /** Asks for a folder and starts an agent there; undefined when cancelled. With `project`, a folder a chat already has, starts another chat there without asking. */
  newChat(kind: AgentKind, project?: string): Promise<AgentInfo | undefined>
  /** The agent's updates: its backlog first, then each event; returns the unsubscribe. */
  watch(agent: string, listener: (update: Update) => void): () => void
  /** Resumes an ended chat first, from its stored session. */
  send(agent: string, text: string): Promise<void>
  respond(agent: string, request: RequestID, answer: Answer): Promise<void>
  interrupt(agent: string): Promise<void>
  stop(agent: string): Promise<void>
  /** A new chat holding the agent's conversation up to and including its message `message`, sent `text` if given (an edited message). Without `message` it starts empty. */
  /** `worktree`: for a chat with its own branch, share it or get a new one with the files as they were at `message`. */
  fork(agent: string, message?: string, text?: string, worktree?: 'same' | 'new'): Promise<AgentInfo>
  /** Merges the main agent's session branch into your checkout; resolves with what happened. */
  mergeSession(agent: string): Promise<string>
  /** The settings of the agent's project: its setup script, and whether every merge waits for your review. */
  projectSettings(agent: string): Promise<ProjectSettings>
  setProjectSettings(agent: string, script: string, review: boolean): Promise<void>
  /** The agent's own review setting: merges of it and the agents under it wait for you. */
  setReview(agent: string, on: boolean): Promise<void>
  /** The tools the agent's session runs without asking you ("*": all), replacing the list. */
  allowTools(agent: string, tools: string[]): Promise<void>
  /** What discarding the agent's branch would lose. */
  discardInfo(agent: string): Promise<DiscardInfo>
  /** Stops the agent and deletes its branch and worktree, whatever they hold. Resolves with what happened. */
  discard(agent: string): Promise<string>
  /** What a merge waiting for review would bring, as a unified diff. */
  reviewDiff(merge: string): Promise<string>
  /** The messages of every chat that contain `query`, newest first (T40). */
  search(query: string): Promise<SearchHit[]>
  /** The messages between the agents of `agent`'s session, you and HussHuss, oldest first (T58). */
  team(agent: string): Promise<TeamMessage[]>
  /** Approves a merge waiting for review, or sends it back with `feedback` and the rejected assumptions (by index). Resolves with what happened. */
  decideReview(merge: string, report: string, approve: boolean, feedback: string, rejected: number[]): Promise<string>
  /** Shows the agent's tmux pane: `listener` gets the screen as it is, then every byte the pane prints. Resolves with the close function. */
  openTerminal(agent: string, cols: number, rows: number, listener: (data: Uint8Array) => void): Promise<() => void>
  terminalInput(agent: string, data: string): void
  resizeTerminal(agent: string, cols: number, rows: number): void
}
