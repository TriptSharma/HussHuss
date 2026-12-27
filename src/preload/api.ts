// The bridge between the window process and the UI. Types only, so both sides can import it.
import type { AgentKind, Answer, RequestID } from '../core/agent/interface'
import type { AgentCli, AgentFiles, AgentInfo, CliModels, CliUpdate, Commit, DiscardInfo, DoctorCheck, DoctorReport, Entry, FileChange, FixAction, PendingReview, ProjectSettings, SearchHit, SessionHistory, Spent, TaskInfo, TeamMessage, ToolName } from '../core/ui-protocol'

export type { AgentCli, AgentFiles, AgentInfo, CliModels, CliUpdate, Commit, DiscardInfo, DoctorCheck, DoctorReport, Entry, FileChange, FixAction, PendingReview, ProjectSettings, SearchHit, SessionHistory, Spent, TaskInfo, TeamMessage, ToolName }

/** `backlog` (every entry so far) arrives first on each watch, then one `entry` per event. */
export type Update = { commandOutput: { id: string; output: string } } | { backlog: Entry[] } | { entry: Entry }

/** Where a click on a notification takes you (T39): an agent's chat, or the review queue. */
export type OpenTarget = { agent: string } | { review: true }

/** What the app menu's shortcuts ask the window to do (T41). */
export type Command = 'newChat' | 'newCodexChat' | 'newAgyChat' | 'switcher' | 'search' | 'stop' | 'fork' | 'tree' | 'terminal' | 'setup'

/** The in-app updater (I5), for the status bar. */
export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'available'; current: string; version: string; notesUrl: string }
  | { state: 'downloading'; version: string; percent?: number }
  | { state: 'installing'; version: string }
  | { state: 'failed'; message: string; version?: string; notesUrl?: string }

export interface UpdateState {
  status: UpdateStatus
  /** Set after an update while an agentd of the old build still runs this many agents: it finishes when they stop. */
  finishing?: number
  /** The agent CLIs with a newer version, from the same checks. */
  cli?: CliUpdate[]
}

export type UpdateAction = 'install' | 'notes' | 'check' | 'dismiss'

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
  /** The models each signed-in CLI offers now (T69). */
  models(): Promise<CliModels[]>
  /** Changes a chat's model and effort: at once for its own CLI, at your next message for another's. */
  setModel(agent: string, kind: AgentKind, model: string, effort?: string): Promise<void>
  /** Starts an agent in `project`: a folder a chat already has starts without questions; one from `pickFolder` asks about git if it needs to.
   *  Without `project` it asks for a folder first. Undefined when cancelled. */
  newChat(kind: AgentKind, project?: string): Promise<AgentInfo | undefined>
  /** Asks for a project folder in the native picker (T71); undefined when cancelled. */
  pickFolder(): Promise<string | undefined>
  /** The agent's updates: its backlog first, then each event; returns the unsubscribe. */
  watch(agent: string, listener: (update: Update) => void): () => void
  /** Resumes an ended chat first, from its stored session. */
  send(agent: string, text: string): Promise<void>
  respond(agent: string, request: RequestID, answer: Answer): Promise<void>
  providerChoice(agent: string, issue: string, choice: AgentKind | 'dismiss' | 'stop'): Promise<void>
  interrupt(agent: string): Promise<void>
  stop(agent: string): Promise<void>
  /** A new chat holding the agent's conversation up to and including its message `message`, sent `text` if given (an edited message). Without `message` it starts empty. */
  /** `worktree`: for a chat with its own branch, share it or get a new one with the files as they were at `message`. */
  handoff(agent: string, task: string, kind: AgentKind): Promise<AgentInfo>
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
  /** What's in `folders` where the agent works, by path from its folder, and what changed since its branch started (T70). */
  files(agent: string, folders: string[]): Promise<AgentFiles>
  /** What the agent's session committed since it started, and from which commit (T70). */
  history(agent: string): Promise<SessionHistory>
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
  /** The setup checks (I2), with the app's own location check; `rescan` looks for the tools again first. */
  doctor(rescan?: boolean): Promise<DoctorReport>
  /** Runs a fix's command in a terminal of its own; resolves with its id for `openTerminal`. Fails without tmux. */
  runFix(check: DoctorCheck['id'], action: string): Promise<string>
  /** Stores the Gemini API key for Antigravity's agents; resolves with the new checks. The key isn't read back. */
  setGeminiKey(key: string): Promise<DoctorReport>
  /** Closes the setup terminals. */
  closeSetup(): Promise<void>
  /** Asks for the tool's executable and uses it (`setToolOverride`); resolves with the new checks, or undefined when cancelled. */
  choosePath(tool: ToolName): Promise<DoctorReport | undefined>
  /** Moves the app to Applications and relaunches it; resolves false when it wasn't moved. */
  moveToApplications(): Promise<boolean>
  /** Shows the agent's tmux pane (or a setup terminal's, by the id from `runFix`): `listener` gets the screen as it is, then every byte the pane prints. Resolves with the close function. */
  openTerminal(agent: string, cols: number, rows: number, listener: (data: Uint8Array) => void): Promise<() => void>
  terminalInput(agent: string, data: string): void
  resizeTerminal(agent: string, cols: number, rows: number): void
  /** The updater's state now and on every change (I5); returns the unsubscribe. */
  onUpdate(listener: (state: UpdateState) => void): () => void
  update(action: UpdateAction): Promise<void>
}
