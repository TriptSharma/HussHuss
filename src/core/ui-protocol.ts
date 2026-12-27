import type { AgentEvent, AgentKind, AgentStatus, ProviderIssue, Answer, Capability, ModelChoice, RequestID, RequestKind, TokenUsage, UserRequest } from './agent/interface'
import type { CheckID } from './doctor'
import type { ToolName } from './tools/types'

export type { AgentCli, CheckID, CheckStatus, DoctorCheck, DoctorReport, FixAction } from './doctor'
export type { CliUpdate } from './update/cli'
export type { ToolName, ToolReport, ToolSource, ToolStatus } from './tools/types'

// The UI protocol between the app window and agentd (DESIGN.md §3.1): one JSON object per line over
// a Unix socket. The window sends requests; agentd replies to each and pushes agent changes.

export type TaskStatus = 'todo' | 'inProgress' | 'done' | 'failed'
export const TASK_SIZES = ['S', 'M', 'L'] as const
export type TaskSize = (typeof TASK_SIZES)[number]
export const SPAWN_REASONS = ['parallel', 'context', 'isolation', 'other-cli'] as const
export type SpawnReason = (typeof SPAWN_REASONS)[number]

/** Tokens and time spent (T61), over `calls` model calls; `ms` is model time, the sum of those calls. */
export interface Spent extends TokenUsage {
  calls: number
  ms: number
}

/** Adds up what was spent. */
export function addSpent(...all: (Spent | undefined)[]): Spent {
  const sum: Spent = { input: 0, cachedInput: 0, output: 0, calls: 0, ms: 0 }
  for (const s of all) if (s) for (const k of Object.keys(sum) as (keyof Spent)[]) sum[k] += s[k]
  return sum
}

/** A task in a session's list (T33, T34). */
export interface TaskInfo {
  id: string
  title: string
  notes?: string
  /** The agent doing it. */
  assignee?: string
  status: TaskStatus
  /** Tasks that must be done first. */
  blockedBy: string[]
  /** How big it was judged to be, and why a sub-agent got it (T62). */
  size?: TaskSize
  reason?: SpawnReason
  /** When it first went inProgress, and when it ended done or failed (T61). */
  startedAt?: number
  finishedAt?: number
  /** What its work spent (T61): its assignee's, with the assignee's sub-agents; for a task the main agent does itself, its calls while the task ran. */
  spent?: Spent
}

/** A signed-in CLI and the models it offers (T69). */
export interface CliModels {
  kind: AgentKind
  label: string
  models: ModelChoice[]
}

export interface AgentInfo {
  providerIssue?: { id: string; reason: ProviderIssue; since: number; alternatives: AgentKind[] }
  handoff?: { strategy?: 'D' | 'I2' | null; estimate?: number | null; task: string | null; previous: AgentKind; current: AgentKind; trigger: string; at: number }
  id: string
  name: string
  /** A main chat's title: the first line of your first message in it (T58). */
  title?: string
  kind: AgentKind
  /** Your folder its session started in, for grouping chats by project (T58). */
  project?: string
  workingDirectory: string
  status: AgentStatus
  capabilities: Capability[]
  /** Latest successful turn in this daemon run, cleared when a new turn starts. */
  completedAt?: number
  /** The agent that started this one with `spawn_agent`. */
  parent?: string
  /** Set when the agent runs in tmux: the command that opens its window in a terminal. The raw terminal view needs it too. */
  attachCommand?: string
  /** A main agent's session branch, which `mergeSession` merges into your checkout. */
  sessionBranch?: string
  /** Its own review setting: merges of this agent and the agents under it wait for you. The project has one too, in `ProjectSettings`. */
  review?: boolean
  /** The model and effort picked for it; without one, its CLI's default (T63, T69). */
  model?: string
  effort?: string
  /** Another CLI's model you picked: it takes the chat over at your next message. shortcut: in agentd's memory only, so a restart forgets the pick. */
  next?: { kind: AgentKind; model: string; effort?: string }
  /** Every model call it made so far, added up (T61). */
  spent?: Spent
  /** On a main chat: the tools you allowed for its whole session, sub-agents included, so they don't ask you; "*" excludes managed commands. */
  allowed?: string[]
  /** Its branch's merge, waiting for your review. */
  pendingMerge?: PendingReview
  /** A main agent's session task list (T34), when it has one. */
  tasks?: TaskInfo[]
  /** A writer's own branch, while its worktree is there to discard. */
  branch?: string
  /** Its branch and worktree were removed, after a merge or a discard, so it can't be resumed. */
  removed?: boolean
  /** The agent this chat was forked from (T32). */
  forkedFrom?: string
  /** Its open questions and permission requests (T38), oldest first, with when each was asked (ms since 1970). */
  requests?: { request: UserRequest; since: number }[]
  /**
   * Your messages sent mid-turn that it hasn't read yet: it reads them when the turn ends. Still here once it
   * has ended, they were never delivered. shortcut: kept in agentd's memory only, so an agentd restart forgets them.
   */
  queued?: string[]
}

/** What discarding an agent's branch would lose. */
export interface DiscardInfo {
  branch: string
  /** Commits on no other branch. */
  commits: number
  /** Files changed or untracked in its folder. */
  files: string[]
}

/** A file git says changed: `A` added, `M` modified, `D` deleted, `R` renamed, or another of git's letters. */
export interface FileChange {
  status: string
  path: string
}

export interface FolderEntry {
  name: string
  folder: boolean
}

/** The files where an agent works (T70). */
export interface AgentFiles {
  /** What's in each folder asked for, by its path from the agent's folder ('' is that folder), or its full path in `temp`. One that is gone is left out. */
  folders: Record<string, FolderEntry[]>
  /** What differs from the commit its branch started from, committed or not. Empty outside git. */
  changes: FileChange[]
  /** The folder with its commands' temporary files, which is in `folders` too; absent when it has none. */
  temp?: string
}

export interface Commit {
  hash: string
  parents: string[]
  author: string
  at: number
  /** The branches whose last commit this is. */
  branches: string[]
  subject: string
  /** The files it changed; empty for a merge, whose files are in the commits it brought. */
  files: FileChange[]
}

/** What a session committed since it started (T70). */
export interface SessionHistory {
  /** The session branch, and the one checked out in your folder when it started. */
  branch: string
  baseBranch: string
  /** The commit the session started from. */
  base: Commit
  /** Newest first, every commit before its parents: the session's, and those of its sub-agents' branches. */
  commits: Commit[]
  /** There are older ones than `commits` holds. */
  more: boolean
  /** The session's worktree, while it exists: the commit it's on, and what isn't committed in it. */
  working?: { head: string; uncommitted: FileChange[] }
}

/** A message that matches a search (T40). */
export interface SearchHit {
  agent: string
  /** Who wrote it: you, the agent, its parent, or HussHuss. */
  author: 'me' | 'agent' | 'parent' | 'system'
  at: number
  /** The message's place in its chat, counting yours and the agent's from 0. */
  index: number
  /** The text around the first match, on one line. */
  snippet: string
}

/**
 * One message in a session's team (T58): who sent it to whom. `from` and `to` are agent ids, or `you` and `husshuss`.
 * task: a parent's first message to a sub-agent; message: its later ones; result: a sub-agent's answer back; you: your
 * message to an agent; asks and answer: a request to you and your answer, with `request` (and `answer`); note: from
 * HussHuss; held: a sub-agent held until merges land, named `toName`, which has no agent yet.
 */
export interface TeamMessage {
  at: number
  from: string
  to: string
  kind: 'task' | 'message' | 'result' | 'you' | 'asks' | 'answer' | 'note' | 'held'
  text: string
  request?: RequestKind
  answer?: Answer
  toName?: string
  /** What the receiver's model calls took from this message until the next one it got (T61): the cost of handling it. */
  spent?: Spent
}

/** A merge waiting for your review: its branch, the branch it goes into, the agent that asked, and the report it was asked with. */
export interface PendingReview {
  id: string
  branch: string
  into: string
  by: string
  /** The sub-agent's latest report: a new one replaces it while the merge waits. `id` is checked when you decide. */
  report: { id: string; goal: string; approach: string; assumptions: string[] }
}

/** A project's settings, and the project folder they belong to. */
export interface ProjectSettings {
  project: string
  /** Runs in each new worktree; '' for none. */
  script: string
  /** Every merge in the project waits for your review. */
  review: boolean
}

/** One agent event with the status `AgentStatusTracker` derived after it. */
export interface Entry {
  event: AgentEvent
  status: AgentStatus
  /** When agentd got it, in ms since 1970 (T61). */
  at?: number
  /** On a `requestResolved` answered through HussHuss: the answer given. */
  answer?: Answer
}

/** agentd's answer to `hello`. */
export interface AgentdHello {
  /** Identifies agentd's build, so the app can replace an agentd left over from another build. */
  stamp: string
  kinds: AgentKind[]
  /** Each kind's name, like "Claude Code" (T63). */
  labels?: Record<string, string>
  /** Its RUNNER_PROTOCOL (runner-link.ts), which its runners speak too; absent before I5, meaning 1. */
  runnerProtocol?: number
  /** Agents whose process runs (any status but done and failed); absent before I5. */
  running?: number
}

export type UiCall =
  /** Resolves with an `AgentdHello`. */
  | { type: 'hello' }
  /** `git` for a new chat: 'ask' fails with notGitRepo when the folder has no commit to branch from; 'init' sets up git there first. */
  | { type: 'launch'; kind: AgentKind; name: string; workingDirectory: string; readOnly?: boolean; git?: 'ask' | 'init' }
  | { type: 'send'; agent: string; text: string }
  | { type: 'respond'; agent: string; request: RequestID; answer: Answer }
  | { type: 'providerChoice'; agent: string; issue: string; choice: AgentKind | 'dismiss' | 'stop' }
  | { type: 'interrupt'; agent: string }
  | { type: 'stop'; agent: string }
  /** Starts a new process for an ended agent's stored session, with the same id and history. Resolves with its AgentInfo. */
  /**
   * Starts a new chat holding the agent's conversation up to and including its message `message`, then sends it
   * `text` if given: an edited message of yours (T31). Without `message` the new chat starts empty, for editing your first message. Resolves with its AgentInfo.
   */
  /** `worktree`: for a chat with its own branch, share it ('same', files as they are now) or get a new one ('new', the default, files as they were at `message`). */
  | { type: 'handoff'; agent: string; task: string; kind: AgentKind }
  /** Asks every installed CLI for its models. Resolves with `CliModels[]`, leaving out a CLI that's signed out or doesn't answer. */
  | { type: 'models' }
  /** Changes a chat's model and effort: at once for its own CLI, at your next message for another's. */
  | { type: 'setModel'; agent: string; kind: AgentKind; model: string; effort?: string }
  | { type: 'fork'; agent: string; message?: string; text?: string; worktree?: 'same' | 'new' }
  /** Merges a main agent's session branch into what is checked out in its project folder. Resolves with what happened, as a sentence. */
  | { type: 'mergeSession'; agent: string }
  /** The settings of the agent's project. Resolves with its `ProjectSettings`. */
  | { type: 'projectSettings'; agent: string }
  | { type: 'setProjectSettings'; agent: string; script: string; review: boolean }
  /** The agent's own review setting. */
  | { type: 'setReview'; agent: string; on: boolean }
  /** The tools the agent's session runs without asking you ("*" excludes managed commands), replacing the list. Open requests they cover are allowed. */
  | { type: 'allowTools'; agent: string; tools: string[] }
  /** The changes a merge waiting for review would bring, as a unified diff. */
  | { type: 'reviewDiff'; merge: string }
  /** The messages of every chat that contain `query`, newest first, as `SearchHit`s (T40). */
  | { type: 'search'; query: string }
  /** The messages between the agents of `agent`'s session, you and HussHuss, oldest first, as `TeamMessage`s (T58). */
  | { type: 'team'; agent: string }
  /**
   * Approves a merge waiting for review, or sends the sub-agent back with the changes to make: `feedback`, and the assumptions
   * rejected, by index. `report` is the report you saw; if the sub-agent has handed in a newer one, nothing happens. Resolves with what happened.
   */
  | { type: 'review'; merge: string; report: string; approve: boolean; feedback: string; rejected: number[] }
  /** The files where the agent works: what's in `folders`, and what changed since its branch started. Resolves with `AgentFiles` (T70). */
  | { type: 'files'; agent: string; folders: string[] }
  /** What the agent's session committed since it started, and from which commit. Resolves with a `SessionHistory` (T70). */
  | { type: 'history'; agent: string }
  /** What discarding the agent's branch would lose. Resolves with a `DiscardInfo`. */
  | { type: 'discardInfo'; agent: string }
  /** Stops the agent and deletes its branch and worktree, whatever they hold. Resolves with what happened. */
  | { type: 'discard'; agent: string }
  /** Pushes the agent's `backlog`, then each later `entry`, to this connection. */
  | { type: 'watch'; agent: string }
  /** Streams the agent's tmux pane (or a setup terminal's, by its id from `runFix`) to this connection as `terminal` pushes, starting with the screen as it is. */
  | { type: 'openTerminal'; agent: string; cols: number; rows: number }
  /** Keys typed in the raw terminal. */
  | { type: 'terminalInput'; agent: string; data: string }
  | { type: 'resizeTerminal'; agent: string; cols: number; rows: number }
  | { type: 'closeTerminal'; agent: string }
  /** Where agentd found tmux, Claude Code, Codex and git (I1). Resolves with the last scan's `ToolReport`. */
  | { type: 'tools' }
  /** Looks for the tools again, reading your login shell's PATH afresh. Resolves with the new `ToolReport`. */
  | { type: 'rescanTools' }
  /**
   * Uses `path` for the tool ahead of anything found, or with null goes back to finding it, then scans again. Resolves with
   * the new `ToolReport`. A path that isn't an executable file is refused. A new tmux path takes effect when agentd restarts.
   */
  | { type: 'setToolOverride'; tool: ToolName; path: string | null }
  /**
   * The setup checks (I2): tmux, git, each CLI and its sign-in, with the fixes for each. Resolves with a `DoctorReport`.
   * With `rescan`, looks for the tools again first (Check again). Each CLI's sign-in check has a 10s limit.
   */
  | { type: 'doctor'; rescan?: boolean }
  /**
   * The agent CLIs with a newer version (`CliUpdate[]`), each with its update command, which `runFix` runs as check `<cli>`,
   * action `update`. With `check`, the latest versions are looked up online first; failed lookups are skipped quietly.
   */
  | { type: 'cliUpdates'; check?: boolean }
  /**
   * Runs a fix's command (an install or sign-in from the last `doctor`) in a tmux window of its own. Resolves with
   * `{terminal}`, an id `openTerminal` shows like an agent's. Fails when there's no tmux: the window then offers to copy the command.
   */
  | { type: 'runFix'; check: CheckID; action: string }
  /** Stores the Gemini API key agy's agents use (G4). Resolves with the new `DoctorReport`; the key is never sent back. */
  | { type: 'setGeminiKey'; key: string }
  /** Closes every setup terminal. */
  | { type: 'closeSetup' }
  /** Exits agentd. Its agents keep running in tmux, and the next agentd reattaches them. */
  | { type: 'quit' }

export type UiRequest = UiCall & { id: number }

export type UiPush =
  | { type: 'commandOutput'; agent: string; id: string; output: string }
  | { type: 'reply'; id: number; result?: unknown; error?: { code: string; message: string } }
  /** Sent on connect and whenever an agent is added or changes status. */
  | { type: 'agents'; agents: AgentInfo[] }
  /** Every entry so far, in order with the `entry` pushes: a reply could arrive after a later entry. */
  | { type: 'backlog'; agent: string; entries: Entry[] }
  | { type: 'entry'; agent: string; entry: Entry }
  /** Bytes for the raw terminal, base64-encoded. */
  | { type: 'terminal'; agent: string; data: string }
