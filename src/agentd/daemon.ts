import { commandPlan } from './command-safety'
import { githubPlan } from './github'
import { commandOptions, QuotaError, runCommand, stopLeftovers } from './command'
import { chatContext, handoffContext, historyPage } from './handoff-context'
import { PONYTAIL } from './ponytail'
import { route, type RoutingSignal } from './routing'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { type Server, type Socket, connect, createServer } from 'node:net'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import {
  type AgentAdapter,
  type AgentEvent,
  type AgentKind,
  type AgentSession,
  type AgentStatus,
  type Answer,
  type RequestKind,
  type SessionEnd,
  type SessionRef,
  type UserRequest,
  AgentError,
  AgentStatusTracker,
  canFork,
} from '../core/agent/interface'
import { RUNNER_PROTOCOL, type RunnerHub, reattachRunner } from '../core/agent/runner-link'
import { type ControlCall, type ControlReply, isAppTool, toolsFor } from '../core/control-protocol'
import { APP_NAME } from '../core/identity'
import { PaneView } from '../core/tmux/pane-view'
import { TmuxServer } from '../core/tmux/server'
import { shellQuote } from '../core/tmux/tmux'
import { type AgentFiles, type AgentInfo, type AgentdHello, type CliModels, type DiscardInfo, type Entry, type ProjectSettings, SPAWN_REASONS, type SessionHistory, type Spent, type SpawnReason, TASK_SIZES, type TaskInfo, type TaskSize, type TaskStatus, type UiPush, type UiRequest, addSpent } from '../core/ui-protocol'
import { type MergeStatus, type NewAgent, type PendingMerge, type Report, type SessionBranchRow, type Snapshot, type Store, type StoredAgent, TASK_STATUSES, type Task, type WorktreeRow } from './store'
import type { TempDisk } from './temp-disk'
import { branchStart, changedSince, listFolders, sessionHistory } from './session-files'
import { teamLog } from './team'
import { type AgentdDoctor, SETUP_TERMINAL_PREFIX, setupCommand, setupTerminalID } from './doctor'
import type { ToolsHost } from './tools'
import { type Worktree, type WorktreeManager, git, mainCheckout, runSetup, snapshot } from './worktrees'
import { jsonLine } from '../core/json-line'

interface Agent {
  info: AgentInfo
  session: AgentSession
  drained?: Promise<void>
  readOnly: boolean
  watchers: Set<Connection>
  /** Answers given here, until their `requestResolved` records them. */
  answers: Map<string, Answer>
  /** Each model call it made, with when it ended (T61), for its tasks' share. */
  calls: { at: number; spent: Spent }[]
  /** Model calls reported in the running turn: none means the turn's total stands for them. */
  turnCalls?: number
  /** The agent's tmux window id, when it runs in tmux. */
  window?: string
  /** The agent that spawned this one through `spawn_agent`. */
  parent?: Agent
  /** Text of each agent message in the running turn, by message id: the turn's result is the last one. */
  turnText: Map<string, string>
  /** How its last turn ended, for `wait_for_agent`. */
  lastResult?: string
  /** `wait_for_agent` calls waiting for this agent's turn to end. */
  waiters: Set<(result: string) => void>
  /** Its wait_for_agent calls under way: each ends early when a message reaches it mid-turn, so it reads that now (T64). */
  wakes: Set<(who: string) => void>
  /** Sub-agent results that came in mid-turn, by sub-agent id: sent as one message when the turn ends,
   *  unless `wait_for_agent` picks them up first. */
  unread: Map<string, string>
  /** A main agent's project folder (yours) and session branch, which "Merge session branch" merges there. */
  project?: string
  sessionBranch?: SessionBranchRow
  /** A writing sub-agent's own branch and worktree. */
  worktree?: WorktreeRow
  /** For the spawn result: the parent's commit its branch starts from, and how many of the parent's files were uncommitted, so left out. */
  origin?: { commit: string; uncommitted: number }
  /** The running turn's submit_work call, and whether it succeeded: the turn's result then carries the report. */
  reportCall?: string
  reported?: boolean
  /** Its status, from its events so far. */
  tracker: AgentStatusTracker
  /** Failures by command for this turn. A terminal quota error consumes the remaining retries. */
  failures?: Map<string, number>
  monitor?: ReturnType<NonNullable<AgentAdapter['monitorProvider']>>
  /** Live previews go only to UI watchers. */
  commands?: Map<string, { controller: AbortController; output: string }>
  /** Open local questions and command approvals. An absent answer withdraws the card. */
  asks: Map<string, (answer?: Answer) => void>
  /** Who gets the result of its next turn, when send_to_agent started it: the sender, not its parent. */
  replyTo?: Agent
  /** stop_agent is stopping it: it can't start sub-agents meanwhile. */
  stopping?: boolean
  /** A restart ended it mid-turn (T52): resuming its parent brings it back. A stop or a finished turn leaves it unset. */
  cutOff?: boolean
  /** Its sub-agents are being brought back (T52): results for it are held, to go out with its note. */
  restoring?: boolean
  /** What you wrote, when you started its running turn by messaging it directly: its parent is told so with the result (T36). */
  fromUser?: string
  /** What you wrote to it mid-turn during its running turn (T59), for its parent; then kept for a turn the CLI starts on its own for it. */
  steered?: string[]
  lastSteered?: string
  /** The latest snapshot of the files in its folder, taken when a turn starts and after each tool call. */
  files?: Promise<Snapshot | undefined>
}

/** A spawn_agent call held until the writers it names are merged into its caller's branch (T55). */
interface Held {
  caller: Agent
  name: string
  writes: boolean
  /** The ids of the writers it still waits for: started agents, or held ones. */
  after: string[]
  /** The task it will do, so tasks blocked by that one wait for it too (T64). */
  task?: string
  /** Starts it, and returns spawn_agent's usual result. */
  start: () => Promise<string>
}

/** How any agent plans work it splits (T64): a graph of what each piece needs, run as fast as that allows. */
const GRAPH =
  "Plan split work as a graph in the task list before you start any of it: one task per piece, with blocked_by naming the tasks whose output it needs, such as code it calls, tests or docs for new code, or a plan it follows. " +
  'Then start them all in the same turn, in the order of the graph: tasks that need nothing run at once, the first of the longest chain first; a blocked task started with its task_id is held, and starts by itself the moment the writers of what it needs are merged into your branch. ' +
  "Don't start a piece before what it needs is done; if part of it doesn't need that, make the part its own task."
/** Messages reach a Claude Code agent mid-turn (T64). */
const MID_TURN =
  'Messages reach you mid-turn, even while you wait for a sub-agent: from the user, from your parent, and each sub-agent result. Act on each as it comes, such as merging a finished writer so the work waiting for it starts, then carry on.'
/** A sub-agent may split its own task (T64). */
const SPLIT =
  "If your task has independent pieces that are each sizable (3 or more files, a module to read, a long build or test run), you may split it the same way: give each piece to a sub-agent of your own, and do small pieces yourself. Each costs tokens and time to start, so don't split small work."

/**
 * The main agent's role (T34): a read-only coordinator that plans with the task list, delegates every
 * change, and merges the results. Without it, Codex reads its read-only sandbox as "no changes at all".
 */
const COORDINATOR = [
  'You are the main agent in HussHuss, a coordinator. You can read this project but not change it, on purpose: sub-agents make the changes, and you plan, check and merge their work.',
  "Plan before you start anything. Split the request into tasks in the session's task list with create_task.",
  GRAPH,
  'Start a sub-agent for each task with spawn_agent and its task_id. Give each sub-agent everything it needs: it sees nothing of this conversation. A sub-agent may split a big task of its own the same way, so give a big area to one sub-agent rather than its every piece.',
  "A writing sub-agent gets its own git branch and worktree, from your folder's last commit. Use writes: false for research or review.",
  "After starting sub-agents, wait for them with wait_for_agent in the same turn, then reply. If you end your turn instead, each result that comes back while you're idle starts a turn of its own, which costs more. End your turn without waiting only when the work will take long and the user may want you meanwhile.",
  "When a writer hands in its report, read it and check its changes, then merge it into this session's branch with merge_agent, which marks its task done. If something is wrong, ask it for changes with send_to_agent rather than starting over.",
  'A held task starts from your branch once the work it needs is merged; the merge result says when it starts, then wait for it.',
  "A merge result also lists your writers still at work on branches from before that merge. If one of them needs the change, tell it with send_to_agent to merge your branch and adapt.",
  "Before you report back, read the merged result as a whole. If the parts don't fit together, start a follow-up task instead of passing the problem on.",
  'Use ask_user only for a decision you cannot make yourself; otherwise decide, and say what you assumed. Stop work that is no longer needed with stop_agent.',
  "The user brings the session's work into their own checkout with Merge session branch. Delegating is how changes are made here, not a way around your sandbox.",
].join(' ')
/**
 * A main agent that reads and writes (T62): it does small work itself and starts sub-agents only when they pay,
 * since each starts with nothing of this conversation and re-reads what it needs.
 */
const LEAD = [
  "You are the main agent in HussHuss. You read and change this project in the session's own git branch and folder; the user brings the work into their checkout with Merge session branch.",
  'Sub-agents cost tokens and time before they do any work: each starts with nothing of this conversation and re-reads what it needs, and a writer commits and hands in a report that you read and merge, about 90k more input tokens and 15 s more for a one-file change, measured.',
  'Do small or quick work yourself: a fix, a few edits in one or two files, anything about as short to do as to explain. A small request needs no task list.',
  'Size bigger work before you act, and look around with a quick search first if you need to. S: 1–2 files, about 50 changed lines or fewer, nothing new to read; do it yourself. ' +
    "M: 3–6 files, or a module to read first; do it yourself when it's the only piece. L: many files or areas, long runs such as tests or builds, or a big read; give it to a sub-agent.",
  'When you split work into pieces that run at the same time, give every M or L piece to a sub-agent and only coordinate. Everything you read and write stays in your context and is resent with each of your later calls (waiting, checking, merging), so a piece you do yourself costs several times what its sub-agent would.',
  "Start a sub-agent only with a reason: parallel, independent sizable pieces at the same time; context, a broad search or review that would fill your context (writes: false); isolation, a risky change kept on its own branch; other-cli, another CLI or model. Give spawn_agent its size and reason.",
  "For work in parts, plan it in the session's task list with create_task, each with a size. " + GRAPH,
  'Mark a task you do yourself inProgress, which makes it yours, then done, so its cost is measured. A sub-agent may split a big task of its own the same way, so give a big area to one sub-agent rather than its every piece.',
  'A writing sub-agent starts from your last commit, and merge_agent needs a clean folder: commit your changes before either.',
  "After starting sub-agents, wait for them with wait_for_agent in the same turn. When a writer hands in its report, check its changes and merge it with merge_agent; if something is wrong, ask it for changes with send_to_agent.",
  'Before you report back, read the result as a whole. Use ask_user only for a decision you cannot make yourself; otherwise decide, and say what you assumed.',
].join(' ')
/** A writing sub-agent on its own branch: what finishing means. */
const WORKER = [
  'You are a sub-agent in HussHuss, working on your own git branch in this folder.',
  'When your task is done, commit your changes, then call the husshuss submit_work tool with your completion report: the goal in your own words, your approach with the files you touched, and each assumption you made without being told.',
  'Your branch cannot be merged without the report. Make it your last step: once you call it, end your turn without changing anything more. Your parent gets the report instead of your last message, so put everything it needs in the report.',
  SPLIT,
  GRAPH,
  'A writing sub-agent you start begins from your last commit, without your uncommitted changes: commit what it needs first. Wait for your sub-agents in the same turn, and once you have checked a report, merge it into your branch with merge_agent, all before your own report.',
].join(' ')
/** A read-only sub-agent (T64): it may split a broad search or review. */
const READER = [
  'You are a read-only sub-agent in HussHuss: you read and report, and change nothing. Your last message is your result, so put everything your parent needs in it.',
  "If your task covers independent areas that are each sizable, such as several modules to search or review, you may give each to a read-only sub-agent of your own (spawn_agent with writes: false), wait for them in the same turn, and combine what they find. Each costs tokens and time to start, so don't split small work.",
].join(' ')
/** What an agent gets with your message mid-turn (T59): it decides whether the message changes its work or is a new task for a sub-agent. */
const steerNote = (agent: Agent, text: string): string =>
  (agent.parent
    ? `The user wrote to you directly while you were working:\n${quote(text)}\n\nDecide what it needs. If it changes or adds to your task, take it into account now. If it's separate work, ${agent.readOnly ? '' : "do it yourself after your task if it's small, or "}start a sub-agent of your own for it with spawn_agent, then carry on with your task. Your parent is told the user wrote to you.`
    : `The user sent this while you were working:\n${quote(text)}\n\nDecide what it needs. If it changes the work in progress, adjust your plan or tell the sub-agents it affects with send_to_agent. If it's a separate task, ${agent.readOnly ? '' : "do it yourself after the current work if it's small, or "}start a new sub-agent for it with spawn_agent. Then carry on.`)

const quote = (text: string) => text.replace(/^/gm, '> ')

/** What an agent gets with another agent's message mid-turn (T64): like yours, it decides whether it changes its work. */
const messageNote = (from: string, text: string, readOnly: boolean): string =>
  `${from} sent this while you were working:\n${quote(text)}\n\nDecide what it needs. If it changes or adds to your task, take it into account now. If it's separate work, ${readOnly ? '' : "do it yourself after your task if it's small, or "}start a sub-agent of your own for it with spawn_agent. Then carry on with your task.`
/** What an agent gets with news from HussHuss mid-turn (T64), such as a sub-agent's result. */
const newsNote = (text: string): string =>
  `This came while you were working:\n${quote(text)}\n\nAct on it now if it affects your work, such as checking and merging a finished writer so the work waiting for it starts, or telling the sub-agents it affects. Then carry on.`
/** Whether its CLI reads a message mid-turn at its next step (Claude Code), or only when the turn ends (Codex). */
const steers = (agent: Agent) => agent.info.capabilities.includes('steer')

/** A tool argument that must be one of `values`. */
function oneOf<T extends string>(value: unknown, values: readonly T[], name: string): T {
  if (values.includes(value as T)) return value as T
  throw new Error(`${name} must be one of: ${values.join(', ')}`)
}

/** An agent's role, and for a CLI that reads messages mid-turn, that it does (T64). */
const instructionsFor = (readOnly: boolean, steer: boolean, parent?: Agent, worktree?: WorktreeRow) => {
  const role = !parent ? (readOnly ? COORDINATOR : LEAD) : worktree ? WORKER : readOnly ? READER : undefined
  const commands = !readOnly && 'Use HussHuss run_command for shell commands. Run finite commands in the foreground. HussHuss streams output to the user and returns the result on exit. Use timeout_seconds instead of sleeping, polling or killing a process. Batch related tests in one invocation and rerun only failing checks. Stop on exhausted quota. Do not retry unchanged failures without diagnosing them.'
  const github = !readOnly && !parent && 'Commands have no GitHub login: when the user asks you to push, open a pull request or merge one, use HussHuss github.'
  // Ponytail's ruleset for every agent that writes code; on its own lines, as it's markdown.
  return [[role, role && steer && MID_TURN, commands, github].filter(Boolean).join(' '), !readOnly && PONYTAIL].filter(Boolean).join('\n\n')
}

/** A report as the parent reads it, with the result. */
const reportText = (report: Report) =>
  [
    'Completion report',
    `Goal: ${report.goal}`,
    `Approach: ${report.approach}`,
    report.assumptions.length ? `Assumptions:\n${report.assumptions.map((a) => `- ${a.text}`).join('\n')}` : 'Assumptions: none',
  ].join('\n')

/** Keeps `info.requests`, the agent's open requests, in step with its events (T38). Says whether they changed. */
function trackRequests(info: AgentInfo, event: AgentEvent): boolean {
  const open = info.requests ?? []
  let next = open
  if (event.type === 'request') next = [...open, { request: event.request, since: Date.now() }]
  if (event.type === 'requestResolved') next = open.filter(({ request }) => request.id !== event.id)
  if (event.type === 'turnFinished' || event.type === 'ended') next = []
  if (next.length === open.length && event.type !== 'request') return false
  if (next.length) info.requests = next
  else delete info.requests
  return true
}

/** The id prefix of ask_user's question cards, which agentd answers itself. */
const ASK = 'ask-'
/** How long ask_user waits for the user, within the CLIs' 31-minute MCP tool timeout. */
const ASK_SECONDS = 1800
/** The id prefix of the github tool's permission cards. */
const GITHUB_ASK = `${ASK}github-`
/** How long those wait, which leaves time for GitHub within the same 31 minutes. */
const GITHUB_SECONDS = 1500

/** For get_agent_status: what each status means to the agent asking. */
const STATUS_MEANING: Record<AgentStatus, string> = {
  idle: 'Not working: waiting for a message.',
  running: 'Working on its turn.',
  waitingInput: 'Waiting for the user to answer a question.',
  waitingPermission: 'Waiting for the user to allow a tool call.',
  done: 'Ended or stopped: `ended` says whether it had finished, or a restart cut it off mid-turn. send_to_agent resumes it, unless its folder was removed.',
  failed: 'Crashed. send_to_agent resumes it, unless its folder was removed.',
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
const depth = (agent: Agent): number => (agent.parent ? depth(agent.parent) + 1 : 0)
const rootOf = (agent: Agent): Agent => (agent.parent ? rootOf(agent.parent) : agent)
const isUnder = (agent: Agent, ancestor: Agent): boolean => !!agent.parent && (agent.parent === ancestor || isUnder(agent.parent, ancestor))

/** Records a model call (T61). A turn whose CLI reported only its total counts as one record with no calls. */
function trackSpent(agent: Agent, event: AgentEvent, at: number): void {
  if (event.type === 'turnStarted') agent.turnCalls = 0
  if (event.type === 'usage') agent.turnCalls = (agent.turnCalls ?? 0) + 1
  const spent: Spent | undefined =
    event.type === 'usage' ? { ...event.usage, calls: 1, ms: event.ms } : event.type === 'turnFinished' && event.usage && !agent.turnCalls ? { ...event.usage, calls: 0, ms: 0 } : undefined
  if (!spent) return
  agent.calls.push({ at, spent })
  agent.info.spent = addSpent(agent.info.spent, spent)
}

const MESSAGE_EVENTS = new Set(['messageStarted', 'textDelta', 'messageFinished'])

/** A fork's starting entries (T30): the conversation up to and including agent message `message`, with its turn closed. */
function cut(entries: Entry[], message: string): Entry[] {
  const end = entries.findLastIndex(({ event }) => MESSAGE_EVENTS.has(event.type) && 'id' in event && event.id === message)
  if (end < 0) throw new AgentError('unknownMessage', message)
  const kept = entries.slice(0, end + 1)
  const open = kept.findLastIndex(({ event }) => event.type === 'turnStarted') > kept.findLastIndex(({ event }) => event.type === 'turnFinished')
  return open ? [...kept, { event: { type: 'turnFinished', outcome: { type: 'completed' } }, status: 'idle', at: kept.at(-1)?.at }] : kept
}

/** The branch an agent owns, which merge_agent merges into: a main agent's session branch, or a writer's own. A reader owns none. */
/** The folder whose files an agent's messages are snapshotted from: its session worktree, or its own while it has one. */
/** A chat's title: the first line of a message, cut to fit a card. */
export const titleOf = (text: string): string => {
  const line = text.trim().split('\n')[0]!.trim()
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line
}

const snapshotted = (agent: Agent): string | undefined => agent.sessionBranch?.worktree ?? (agent.info.removed ? undefined : agent.worktree?.path)
/** The ref that keeps an agent's snapshots. */
const snapshotRef = (id: string) => `refs/${APP_NAME.toLowerCase()}/snapshots/${id}`

const ownBranch = (agent: Agent): { branch: string; path: string } | undefined =>
  agent.sessionBranch ? { branch: agent.sessionBranch.branch, path: agent.sessionBranch.worktree } : agent.readOnly ? undefined : agent.worktree

/** The main chat, or fork of one, whose session branch the agent works under. */
const sessionOf = (agent: Agent): Agent => (agent.sessionBranch || !agent.parent ? agent : sessionOf(agent.parent))

/** The branch checked out where the agent works, and the one it started from. A reader works in its parent's folder. */
const branchOf = (agent: Agent): { branch: string; base: string } | undefined => {
  if (agent.sessionBranch) return agent.sessionBranch
  const above = agent.parent && branchOf(agent.parent)
  return agent.worktree ? { branch: agent.worktree.branch, base: above?.branch ?? 'HEAD' } : above
}

/** readline repeats its socket's errors and throws if nobody listens; the socket's own handlers act on them. */
const lineReader = (socket: Socket) => createInterface({ input: socket }).on('error', () => undefined)

const hash = (token: string) => createHash('sha256').update(token).digest('hex')
const isDescendant = (agent: Agent, ancestor: Agent): boolean => !!agent.parent && (agent.parent === ancestor || isDescendant(agent.parent, ancestor))

interface Connection {
  send(push: UiPush): void
  /** Raw terminal views by agent id. */
  terminals: Map<string, PaneView>
}

const isRunning = (agent: Agent) => agent.info.status !== 'done' && agent.info.status !== 'failed'
const midTurn = (status: AgentStatus) => status === 'running' || status === 'waitingInput' || status === 'waitingPermission'
/** Whether an end cuts an agent off (T52): only a stop that finds it mid-turn. A deliberate stop finishes the turn first, and a crash is reported as one. */
const cutsOff = (end: SessionEnd, before: AgentStatus) => end.type === 'stopped' && midTurn(before)
/** For list_agents and get_agent_status: how an ended agent ended (T52). */
const ending = (agent: Agent) => (agent.info.status === 'done' ? { ended: agent.cutOff ? 'cut off' : 'finished' } : {}) // a failed agent's status says it
/** What a sub-agent brought back after a restart is told first (T52). */
const CONTINUE = 'HussHuss restarted and stopped you before you finished your turn. Continue your task from where you left off: your conversation so far is above.'

/** An ended agent's session, until `resume` gives it a new one. */
function endedSession(ref: SessionRef): AgentSession {
  const ended = () => Promise.reject(new AgentError('sessionEnded', 'this chat has ended; resume it first'))
  return { ref, events: (async function* () {})(), send: ended, respond: ended, interrupt: ended, configure: ended, stop: () => Promise.resolve() }
}

export interface AgentdOptions {
  adapters: Partial<Record<AgentKind, AgentAdapter>>
  /** Identifies this build: the app replaces an agentd whose stamp differs. */
  stamp: string
  onQuit: () => void
  store: Store
  /** The app's tmux server, for raw terminal views; absent without tmux. */
  tmux?: TmuxServer
  /** The runner socket the adapters use, for reattaching agents after a restart. */
  hub?: RunnerHub
  /** Gives each session its own branch; without it, main agents run in the project folder. */
  worktrees?: WorktreeManager
  /** Where tmux and the CLIs were found, and the paths you set for them (I1). */
  tools?: ToolsHost
  /** The setup checks (I2). */
  doctor?: AgentdDoctor
  /** Keeps each agent's temporary files; without it, a command's go when it ends. */
  temp?: TempDisk
}

/** agentd's core: owns the agents and serves the UI protocol (DESIGN.md §3.1). */
export class Agentd {
  private readonly agents = new Map<string, Agent>()
  private readonly connections = new Set<Connection>()
  private readonly sockets = new Set<Socket>()
  private readonly servers: Server[] = []
  /** Agents by the sha256 of their control token. */
  private readonly byToken = new Map<string, Agent>()
  private readonly reservedTasks = new Set<string>()
  /** Agents being handed off; each promise settles once the handoff is over, whether it worked or not. */
  private readonly switching = new Map<string, Promise<void>>()
  private readonly resuming = new Set<string>()
  /** Merges waiting for the user's review, by merge id. */
  private readonly reviews = new Map<string, PendingMerge>()
  /** spawn_agent calls waiting for merges before they start, by the agent id they will have (T55). Kept in memory only. */
  private readonly held = new Map<string, Held>()

  private adapters: AgentdOptions['adapters']
  private readonly stamp: string
  private readonly onQuit: () => void
  private readonly store: Store
  private tmux?: TmuxServer
  private readonly hub?: RunnerHub
  private readonly worktrees?: WorktreeManager
  private readonly tools?: ToolsHost
  private readonly doctor?: AgentdDoctor
  private readonly temp?: TempDisk

  constructor(options: AgentdOptions) {
    this.adapters = options.adapters
    this.stamp = options.stamp
    this.onQuit = options.onQuit
    this.store = options.store
    this.tmux = options.tmux
    this.hub = options.hub
    this.worktrees = options.worktrees
    this.tools = options.tools
    this.doctor = options.doctor
    this.temp = options.temp
  }

  /**
   * After a tool scan: the adapters for the CLIs found now, for new chats, resumes and forks; running agents keep theirs.
   * A tmux found only now is used from now on. One that replaces a tmux in use waits for agentd to restart, since its agents live on the old one's server.
   */
  useTools(adapters: AgentdOptions['adapters'], tmux?: TmuxServer): void {
    this.adapters = { ...this.adapters, ...adapters }
    if (!this.tmux && tmux) this.tmux = tmux
  }

  /**
   * Loads every agent from the store at start. One a previous agentd left running whose tmux window
   * is still alive waits for its runner to reconnect (T20). One whose process is gone (the Mac
   * restarted, tmux was killed) has ended; like every ended agent, it keeps its history and can be resumed (T21).
   */
  async reattach(): Promise<void> {
    const windows = new Map(((await this.tmux?.windows()) ?? []).map((window) => [window.agentID, window]))
    for (const stored of this.store.agents()) {
      const { agent, tracker, open } = this.load(stored)
      if (!isRunning(agent)) continue
      const window = windows.get(stored.id)
      const adapter = this.adapters[stored.kind]
      if (window && !window.isDead && adapter && this.tmux && this.hub) {
        agent.info.status = tracker.status
        // shortcut: requests from before a restart sort first, as the store keeps no time per entry; store one if that order matters.
        if (open.length) agent.info.requests = open.map((request) => ({ request, since: 0 }))
        agent.window = window.id
        agent.info.attachCommand = this.attachCommand(window.id)
        agent.session = reattachRunner(this.hub, this.tmux, stored.id, window.id, stored.sessionRef, adapter.capabilities, open)
        this.byToken.set(stored.tokenHash, agent)
        if (midTurn(agent.info.status)) this.monitorProvider(agent)
        agent.drained = this.pump(agent)
        continue
      }
      const end: SessionEnd =
        window?.isDead && window.exitStatus
          ? { type: 'crashed', exitStatus: window.exitStatus, message: `it exited with status ${window.exitStatus} while HussHuss was closed` }
          : { type: 'stopped' }
      agent.cutOff = cutsOff(end, tracker.status)
      agent.info.status = end.type === 'crashed' ? 'failed' : 'done'
      this.store.append(stored.id, { event: { type: 'ended', end }, status: agent.info.status })
      this.store.setStatus(stored.id, agent.info.status)
    }
    for (const pending of this.store.pendingMerges()) this.showReview(pending)
    this.broadcastAgents()
  }

  /** Rebuilds an agent from the store, ended until it is reattached or resumed: its status, open requests and last result come back as they were. */
  private load(stored: StoredAgent): { agent: Agent; tracker: AgentStatusTracker; open: UserRequest[] } {
    const tracker = new AgentStatusTracker()
    const open = new Map<string, UserRequest>()
    const parent = stored.parentID ? this.agents.get(stored.parentID) : undefined
    const capabilities = [...(this.adapters[stored.kind]?.capabilities ?? [])]
    const info: AgentInfo = { id: stored.id, name: stored.name, kind: stored.kind, workingDirectory: stored.workingDirectory, status: stored.status, capabilities, parent: parent?.info.id }
    info.handoff = this.store.lastHandoff(info.id)
    if (stored.sessionBranch) info.sessionBranch = stored.sessionBranch.branch
    if (stored.review) info.review = true
    if (!parent && stored.allowed.length) info.allowed = stored.allowed
    if (stored.forkedFrom) info.forkedFrom = stored.forkedFrom
    if (stored.model) info.model = stored.model
    if (stored.effort) info.effort = stored.effort
    if (stored.worktree) Object.assign(info, existsSync(stored.worktree.path) ? { branch: stored.worktree.branch } : { removed: true })
    const first = stored.parentID ? undefined : this.store.firstMessage(stored.id)
    if (first) info.title = titleOf(first)
    const agent: Agent = {
      info,
      session: endedSession(stored.sessionRef),
      readOnly: stored.readOnly,
      watchers: new Set(),
      answers: new Map(),
      parent,
      turnText: new Map(),
      calls: [],
      waiters: new Set(),
      wakes: new Set(),
      unread: new Map(stored.unread),
      project: stored.project,
      sessionBranch: stored.sessionBranch,
      worktree: stored.worktree,
      tracker,
      asks: new Map(),
    }
    const boundary = this.store.lastHandoff(stored.id)?.boundary ?? 0
    for (const [index, { event, at = 0 }] of this.store.entries(stored.id).entries()) {
      if (index < boundary) { trackSpent(agent, event, at); continue }
      trackSpent(agent, event, at)
      if (event.type === 'ended') agent.cutOff = cutsOff(event.end, tracker.status)
      tracker.apply(event)
      this.trackResult(agent, event, false)
      if (event.type === 'request') open.set(event.request.id, event.request)
      if (event.type === 'requestResolved') open.delete(event.id)
      if (event.type === 'turnFinished') open.clear()
    }
    // An ask_user question died with the agentd that asked it: its tool call failed then.
    for (const id of [...open.keys()].filter((id) => id.startsWith(ASK))) {
      const event = { type: 'requestResolved', id } as const
      tracker.apply(event)
      this.store.append(stored.id, { event, status: tracker.status })
      open.delete(id)
    }
    this.agents.set(stored.id, agent)
    return { agent, tracker, open: [...open.values()] }
  }

  /** Host-only integration point. No MCP or renderer caller can assert approval or override budgets. */
  async routeTask(id: string, task: string, signal: RoutingSignal) {
    const agent = this.agent(id)
    const { count, last } = this.store.automaticTransfers(task)
    const choice = route(agent.info.kind, signal, count, last, Date.now())
    if (choice) return this.handoff(agent, task, choice.kind, choice.trigger)
  }

  /**
   * Keep the logical agent and its branch. Rotate credentials and start a blank CLI session. Either its sole active
   * `task` goes on there, or, without one, a chat you switched to another CLI's model does, with your message `first` (T69).
   */
  private async handoff(agent: Agent, task: string | undefined, kind: AgentKind, trigger = 'manual', first?: { model: string; effort?: string; text: string }): Promise<AgentInfo> {
    const { info, readOnly, parent, worktree } = agent
    const adapter = this.adapters[kind]
    if ((kind === 'fake' && info.kind !== 'fake') || !this.kinds().includes(kind) || !adapter) throw new Error('CLI unavailable')
    if ([...this.switching.keys()].some(id => this.agents.get(id)?.info.workingDirectory === info.workingDirectory)) throw new Error('Folder handoff in progress')
    if (this.resuming.has(info.id) || agent.stopping || info.removed || info.pendingMerge || info.requests?.length || info.queued?.length || (task !== undefined && this.store.report(info.id)))
      throw new Error('Resolve pending work before switching')
    const active = this.store.tasks(info.id).filter(t => t.assignee === info.id && t.status === 'inProgress')
    if (task !== undefined && (active.length !== 1 || active[0]?.id !== task || this.reservedTasks.has(task))) throw new Error('Select the sole active task for this agent')
    if (task !== undefined && [...this.agents.values()].some(a => a !== agent && !a.readOnly && isRunning(a) && a.info.workingDirectory === info.workingDirectory))
      throw new Error('Another writer shares this folder')
    const running = isRunning(agent)
    const expected = agent.waiters.size > 0 || (running && info.status !== 'idle')
    const over = Promise.withResolvers<void>()
    this.resuming.add(info.id)
    this.switching.set(info.id, over.promise)
    if (task !== undefined) this.reservedTasks.add(task)
    // Its waits end with the old CLI, so a sub-agent's result is held for the new one instead of going to them.
    for (const wake of [...agent.wakes]) wake('You are being handed off')
    let failure: unknown
    try {
      if (isRunning(agent)) await agent.session.stop()
      await agent.drained
      if (isRunning(agent)) throw new Error('Waiting for the old CLI to stop. Retry once stopped.')
      if (this.tmux && (await this.tmux.windows()).some(w => w.agentID === info.id && !w.isDead)) throw new Error('Previous writer is still running')
      await agent.files
      const entries = this.store.entries(info.id)
      const context = task === undefined ? chatContext(entries, first?.text ?? 'Continue the unfinished request. Check existing progress before repeating work.') : handoffContext(entries, this.taskView(agent, active[0]!), this.store.checkpoint(info.id, task))
      const token = randomBytes(16).toString('hex')
      const { model, effort } = first ?? (kind === info.kind ? info : {}) // another CLI doesn't know this one's models
      const session = await adapter.launch({ agentID: info.id, name: info.name, workingDirectory: info.workingDirectory,
        readOnly, model, effort, instructions: instructionsFor(readOnly, adapter.capabilities.has('steer'), parent, worktree), agentToken: token, history: [] })
      try {
        const window = await this.windowOf(info.id)
        this.store.replaceSession(info.id, task, info.kind, kind, trigger, { tmuxWindow: window, sessionRef: session.ref, token, model, effort }, context)
        for (const [key, holder] of this.byToken) if (holder === agent) this.byToken.delete(key)
        this.byToken.set(hash(token), agent)
        Object.assign(agent, { session, window, turnText: new Map(), tracker: new AgentStatusTracker(), lastResult: undefined, cutOff: false, stopping: false, fromUser: undefined, steered: undefined, lastSteered: undefined })
        delete info.next
        Object.assign(info, { kind, model, effort, capabilities: [...adapter.capabilities], status: 'idle', handoff: this.store.lastHandoff(info.id), attachCommand: window && this.attachCommand(window) })
        this.broadcastAgents()
        agent.drained = this.pump(agent)
      } catch (error) {
        await session.stop()
        throw error
      }
      await session.send(first ? { text: first.text, author: 'user', prompt: context.text } : { text: context.text, author: 'system' })
      return info
    } catch (error) {
      failure = error
    } finally {
      if (task !== undefined) this.reservedTasks.delete(task)
      this.switching.delete(info.id)
      this.resuming.delete(info.id)
      if (!failure) over.resolve()
    }
    // The old CLI was stopped for this: bring its chat back, and tell whoever expects a result that none is coming.
    try {
      if (running && !isRunning(agent)) await this.resumeChat(agent).catch(() => undefined)
      const state = isRunning(agent) ? `It is on ${this.adapters[info.kind]!.label}, idle: send it a message to go on.` : 'It has stopped.'
      if (expected) this.deliver(agent, `${info.name}'s handoff to ${adapter.label} failed, so its task is unfinished. ${state}\n\n${failure instanceof Error ? failure.message : String(failure)}`)
    } finally {
      over.resolve()
    }
    throw failure
  }

  private async resume(agent: Agent): Promise<AgentInfo> {
    const { info } = agent
    const adapter = this.adapters[info.kind]
    if (!adapter) throw new AgentError('launchFailed', `${info.kind} is not available`)
    if (!agent.readOnly && [...this.agents.values()].some(a => a !== agent && a.info.workingDirectory === info.workingDirectory && (this.switching.has(a.info.id) || (a.info.handoff?.task && isRunning(a))))) throw new Error('Folder in use by a handoff')
    if (isRunning(agent) || this.resuming.has(info.id)) throw new AgentError('launchFailed', `${info.name} is already running`)
    delete info.queued // undelivered: the old process took them with it
    if (info.removed) throw new AgentError('launchFailed', `${info.name}'s branch was merged or discarded and its folder removed, so it can't be resumed`)
    this.resuming.add(info.id)
    try {
      const token = randomBytes(16).toString('hex')
      const history = this.store.entries(info.id).slice(this.store.lastHandoff(info.id)?.boundary ?? 0).map(({ event }) => event)
      const config = { agentID: info.id, name: info.name, workingDirectory: info.workingDirectory, readOnly: agent.readOnly, model: info.model, effort: info.effort, instructions: instructionsFor(agent.readOnly, steers(agent), agent.parent, agent.worktree), agentToken: token, history }
      const session = await adapter.resume(agent.session.ref, config)
      const window = await this.windowOf(info.id)
      this.store.resumed(info.id, { tmuxWindow: window, sessionRef: session.ref, token })
      for (const [key, holder] of this.byToken) if (holder === agent) this.byToken.delete(key)
      this.byToken.set(hash(token), agent)
      Object.assign(agent, { session, window, turnText: new Map(), tracker: new AgentStatusTracker(), stopping: false, cutOff: false })
      info.attachCommand = window && this.attachCommand(window)
      info.status = 'idle'
      this.broadcastAgents()
      agent.drained = this.pump(agent)
      return info
    } finally {
      this.resuming.delete(info.id)
    }
  }

  /** Every signed-in CLI's models, asked from the CLIs now (T69). */
  private async models(): Promise<CliModels[]> {
    const lists = await Promise.all(
      this.kinds().map(async (kind) => {
        const { label } = this.adapters[kind]!
        const models = await this.adapters[kind]!.listModels().catch((error: unknown) => (console.warn(`${label}'s models: ${String(error)}`), []))
        return { kind, label, models }
      }),
    )
    return lists.filter(({ models }) => models.length)
  }

  /** You picked a model or effort in the chat (T69). Another CLI's waits for your next message (`send`), so picking alone starts nothing. */
  private async setModel(agent: Agent, kind: AgentKind, model: string, effort?: string): Promise<void> {
    const { info } = agent
    if (!this.kinds().includes(kind) || (kind === 'fake' && info.kind !== 'fake')) throw new Error('CLI unavailable')
    if (this.resuming.has(info.id)) throw new Error(`${info.name} is starting. Pick the model again in a moment.`)
    if (kind !== info.kind) {
      info.next = { kind, model, effort }
      return this.broadcastAgents()
    }
    let restart = false
    if (isRunning(agent)) {
      await agent.session.configure(model, effort).catch((error: unknown) => {
        if (!(error instanceof AgentError) || error.code !== 'notSupported') throw error
        // Its runner is from a build before the picker: only a new process takes the model.
        if (info.status !== 'idle') throw new Error(`${info.name} was started by an older HussHuss, which can't change models while it works. Pick it again once its turn ends.`)
        restart = true
      })
    }
    delete info.next
    Object.assign(info, { model, effort })
    this.store.setModel(info.id, model, effort)
    this.broadcastAgents()
    if (!restart) return
    await agent.session.stop()
    await agent.drained
    await this.resumeChat(agent)
  }

  /** Your message to an ended chat: starts the agent, then brings back the sub-agents a restart cut off and tells it about them (T52). */
  private async resumeChat(agent: Agent): Promise<AgentInfo> {
    const info = await this.resume(agent)
    await this.bringBack(agent, (note) => note && this.tell(agent, 'restart', note))
    return info
  }

  /**
   * Resumes the sub-agents of a just-resumed `agent` that a restart cut off, all the way down (T52). Each is told
   * to continue. Then calls `send` with the note for `agent`: who was resumed, who had finished, and results held
   * for it; undefined when none was cut off and nothing was held. A sub-agent already running is left alone.
   * Results for `agent` are held until `send`, which runs with no wait before it, so none overtakes the note.
   */
  private async bringBack(agent: Agent, send: (note: string | undefined) => void): Promise<void> {
    const ended = [...this.agents.values()].filter((a) => a.parent === agent && !a.info.forkedFrom && !isRunning(a))
    const finished = ended.filter((a) => !a.cutOff && !a.info.removed)
    const resumed: Agent[] = []
    const failed: string[] = []
    agent.restoring = true
    try {
      for (const child of ended.filter((a) => a.cutOff)) {
        try {
          await this.resume(child)
          resumed.push(child)
          child.lastResult = undefined // its last result is from before: wait_for_agent waits for this turn's
          await this.bringBack(child, (note) => this.tell(child, 'restart', [CONTINUE, note].filter(Boolean).join('\n\n')))
        } catch (error) {
          failed.push(`${child.info.name} (agent_id ${child.info.id}): ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      agent.restoring = false
    }
    const held = [...agent.unread.values()]
    if (resumed.length + failed.length + held.length === 0) return send(undefined)
    agent.unread.clear()
    this.saveUnread(agent)
    const named = (agents: Agent[]) => agents.map((a) => `${a.info.name} (agent_id ${a.info.id})`).join(', ')
    const note = [
      resumed.length && `A restart stopped these sub-agents of yours before they finished, so HussHuss resumed them and told them to continue: ${named(resumed)}. Their results come to you as before: wait for them with wait_for_agent.`,
      failed.length && `These were cut off too, but couldn't be resumed: ${failed.join('; ')}.`,
      finished.length && `These had finished before the restart: ${named(finished)}. Their results reached you then${held.length ? ', or are below' : ''}.`,
      ...held,
    ]
      .filter(Boolean)
      .join('\n\n')
    send(note)
  }

  private async windowOf(agentID: string): Promise<string | undefined> {
    return this.tmux && (await this.tmux.windows()).find((w) => w.agentID === agentID)?.id
  }

  /**
   * Each terminal gets its own session grouped with the agents' (like the in-app view), gone when it detaches, so switching windows there moves no other terminal (T45).
   * By the server's own tmux's full path (the app's, when packaged: I3), so your tmux, maybe another version, never attaches; quoted if it has spaces.
   */
  private attachCommand(window: string): string {
    const executable = this.tmux!.tmux.executable
    return `${/^[\w/.+:@%=-]+$/.test(executable) ? executable : shellQuote(executable)} ${this.tmux!.tmux.address.join(' ')} new-session -t ${TmuxServer.session} \\; set destroy-unattached on \\; select-window -t ${window}`
  }

  /** Held sub-agent results survive agentd restarting. */
  private saveUnread(agent: Agent): void {
    this.store.setUnread(agent.info.id, [...agent.unread])
  }

  /** Serves the UI protocol on `path` and, given `control`, the agents' control protocol there (DESIGN.md §7). */
  async listen(path: string, control?: string): Promise<void> {
    await this.serve(path, (socket) => this.accept(socket))
    if (control) await this.listenControl(control)
  }

  /** The agents' tool calls. After `reattach()`, so a reattached agent's token is known when its shim retries. */
  listenControl(path: string): Promise<void> {
    return this.serve(path, (socket) => this.acceptControl(socket))
  }

  /** Stops listening and drops every client: server.close alone waits for them to hang up. */
  async close(): Promise<void> {
    for (const agent of this.agents.values()) agent.monitor?.close()
    for (const socket of this.sockets) socket.destroy()
    await Promise.all(this.servers.map((server) => new Promise((resolve) => server.close(resolve))))
    await Promise.all([...this.agents.values()].map((agent) => agent.files)) // a snapshot's git still writing in a worktree
  }

  private async serve(path: string, accept: (socket: Socket) => void): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    if (await answers(path)) throw new Error(`agentd is already running at ${path}`)
    await rm(path, { force: true }) // a stale socket from an agentd that died
    const server = createServer((socket) => {
      this.sockets.add(socket)
      socket.on('error', () => undefined) // 'close' follows
      socket.on('close', () => this.sockets.delete(socket))
      accept(socket)
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve))
    await chmod(path, 0o600)
    this.servers.push(server)
  }

  /** Stops every agent: for tests and shutdown. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.agents.values()].map((agent) => agent.session.stop()))
  }

  private accept(socket: Socket): void {
    const connection: Connection = { send: (push) => void (socket.writable && socket.write(jsonLine(push))), terminals: new Map() }
    this.connections.add(connection)
    socket.on('close', () => {
      this.connections.delete(connection)
      for (const view of connection.terminals.values()) void view.close()
      for (const agent of this.agents.values()) agent.watchers.delete(connection)
    })
    connection.send({ type: 'agents', agents: this.list() })
    lineReader(socket).on('line', (line) => {
      let request: UiRequest
      try {
        request = JSON.parse(line) as UiRequest
      } catch {
        return socket.destroy() // not a UI client
      }
      this.handle(connection, request).then(
        (result) => connection.send({ type: 'reply', id: request.id, result }),
        (error: unknown) => {
          const code = error instanceof AgentError ? error.code : 'failed'
          connection.send({ type: 'reply', id: request.id, error: { code, message: error instanceof Error ? error.message : String(error) } })
        },
      )
    })
  }

  /** One tool call per connection from an agent's MCP shim; the token says which agent is calling. */
  private acceptControl(socket: Socket): void {
    lineReader(socket).once('line', (line) => {
      const reply = (r: ControlReply) => void (socket.writable && socket.end(jsonLine(r)))
      let call: ControlCall
      try {
        call = JSON.parse(line) as ControlCall
      } catch {
        return reply({ text: 'not a control call', isError: true })
      }
      const caller = typeof call.token === 'string' ? this.byToken.get(hash(call.token)) : undefined
      if (!caller) return reply({ text: 'unknown agent token', isError: true })
      this.callTool(caller, call.tool, call.args ?? {}, socket).then(
        (text) => reply({ text }),
        (error: unknown) => reply({ text: error instanceof Error ? error.message : String(error), isError: true }),
      )
    })
  }

  private async callTool(caller: Agent, tool: string, args: Record<string, unknown>, socket: Socket): Promise<string> {
    if (this.switching.has(caller.info.id)) throw new Error('Handoff in progress')
    switch (tool) {
      case 'tools':
        // Not a tool itself: the MCP shim's tools/list, with the CLIs installed and their models (T63).
        return JSON.stringify(toolsFor(this.kinds().map((kind) => ({ kind, label: this.adapters[kind]!.label, models: this.adapters[kind]!.models })), !caller.readOnly && !!this.adapters[caller.info.kind]?.managedCommands, !caller.readOnly && !caller.parent))
      case 'run_command':
        return this.command(caller, args, socket)
      case 'github':
        return this.github(caller, args, socket)
      case 'spawn_agent': {
        const task = typeof args.task === 'string' ? args.task.trim() : ''
        if (!task) throw new Error('spawn_agent needs a task')
        const siblings = [...this.agents.values()].filter((a) => a.parent === caller).length
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : `${caller.info.name}-${siblings + 1}`
        const kind = (args.agent_type ?? caller.info.kind) as AgentKind
        if (!this.adapters[kind]) throw new Error(`agent_type must be one of: ${this.kinds().join(', ')}`)
        const writes = args.writes !== false
        // Any CLI, on any of its models (T63): a CLI that lists its models takes only those.
        const model = text(args.model) || undefined
        const { label, models } = this.adapters[kind]!
        if (model && models && !models.some((m) => m.id === model)) throw new Error(`model for ${label} must be one of: ${models.map((m) => m.id).join(', ')}`)
        // Outside the app's worktrees a writer shares the folder (no git, or a chat from before T23): one at a time there (T29).
        const folder = caller.info.workingDirectory
        const sharing = writes && !this.worktrees?.holds(folder)
        const writing = sharing && [...this.agents.values()].find((a) => a.parent && !a.readOnly && !a.worktree && a.info.workingDirectory === folder && isRunning(a) && (a.info.status !== 'idle' || a.lastResult === undefined))
        if (writing)
          throw new Error(`${writing.info.name} is writing in ${folder}. This folder has no git branches to keep writers apart, so only one works there at a time: wait for it with wait_for_agent, then start the next.`)
        if (caller.stopping) throw new Error('You are being stopped, so you can start no sub-agents.')
        const taskID = text(args.task_id)
        const todo = taskID ? this.store.tasks(caller.info.id).find((t) => t.id === taskID) : undefined
        if (taskID && !todo) throw new Error(`no task ${taskID} in this session's list`)
        // A task that failed, or whose agent has ended, can be given to another.
        if (todo && (todo.status === 'done' || (todo.status !== 'failed' && this.owner(todo)) || this.reservedTasks.has(todo.id) || [...this.held.values()].some(h => h.task === todo.id))) throw new Error('Task already assigned or not pending')
        // Delegating costs more than doing a small change yourself (T62): a caller that can write needs a reason only a sub-agent gives.
        // A read-only caller (a coordinator from before T62, or a reader) can't do it itself, so it isn't asked.
        const size = args.size === undefined ? todo?.size : oneOf(args.size, TASK_SIZES, 'size')
        const reason = args.reason === undefined ? undefined : oneOf(args.reason, SPAWN_REASONS, 'reason')
        if (writes && !caller.readOnly && size === 'S' && reason !== 'isolation' && reason !== 'other-cli')
          throw new Error(
            'Small tasks cost more delegated: a sub-agent adds about 90k tokens and 15 s of fixed steps (starting, committing, its report, your merge). Do it yourself. ' +
              'Start one for a small change only to keep it on its own branch (reason: isolation) or to run it on another CLI or model (reason: other-cli).',
          )
        if (todo) this.store.updateTask(caller.info.id, todo.id, { status: 'todo', assignee: undefined, ...(size && { size }), ...(reason && { reason }) })
        const id = randomUUID()
        const start = async () => {
          if (todo) this.reservedTasks.add(todo.id)
          try { return await this.startChild(caller, id, { kind, name, task, writes, todo, model }) }
          finally { if (todo) this.reservedTasks.delete(todo.id) }
        }
        // A blocked task waits for the writers of what it needs (T64), so it starts the moment they're merged.
        const after = [...new Set([...this.waitsFor(caller, args.after), ...(todo ? this.inputsOf(caller, todo) : [])])]
        if (!after.length) return start()
        this.held.set(id, { caller, name, writes, after, start, task: todo?.id })
        const them = after.length === 1 ? 'it' : 'them'
        return (
          `Held sub-agent "${name}" with agent_id ${id}: it starts once ${this.names(after)} ${after.length === 1 ? 'is' : 'are'} merged into your branch, so its work starts from theirs. ` +
          `Wait for ${them} and merge ${them} with merge_agent as usual: the merge's result says when ${name} starts, then wait for it. If one is discarded or fails, it's cancelled and you're told.`
        )
      }
      case 'submit_work': {
        if (!caller.parent) throw new Error('submit_work is for sub-agents: it hands a report to the agent that started you, and you have none.')
        const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
        const approach = typeof args.approach === 'string' ? args.approach.trim() : ''
        if (!goal || !approach) throw new Error('submit_work needs a goal and an approach')
        const { assumptions } = args
        if (!Array.isArray(assumptions) || assumptions.some((a) => typeof a !== 'string')) throw new Error('assumptions must be a list of strings, one per decision, or [] for none')
        const listed = (assumptions as string[]).map((a) => a.trim()).filter((a) => a && !/^none\.?$/i.test(a))
        await this.mergesCleanly(caller)
        const report = this.store.addReport(caller.info.id, { goal, approach, assumptions: listed })
        const waiting = caller.info.pendingMerge && this.reviews.get(caller.info.pendingMerge.id)
        if (waiting) {
          // The review waiting for the user shows, and merges with, the latest report.
          this.store.setMergeReport(waiting.id, report.id)
          this.showReview({ ...waiting, report: report.id })
          this.broadcastAgents()
        }
        return (
          'Report submitted. Your parent gets it instead of your last message when your turn ends, so put everything it needs in the report.' +
          (waiting ? " Your merge waiting for the user's review now shows this report." : '')
        )
      }
      case 'merge_agent':
        return this.mergeAgent(caller, String(args.agent_id))
      case 'wait_for_agent': {
        await this.switching.get(String(args.agent_id))
        const held = this.held.get(String(args.agent_id))
        // Waiting would hang: it starts only when the caller merges what it waits for.
        if (held?.caller === caller) return `${held.name} hasn't started: it starts once ${this.names(held.after)} ${held.after.length === 1 ? 'is' : 'are'} merged into your branch. Wait for and merge those first; the merge's result says when ${held.name} starts.`
        const target = this.reach(caller, args.agent_id)
        const seconds = Math.min(Math.max(Number(args.timeout_seconds) || 600, 1), 1800)
        const finished = target.info.status === 'done' || target.info.status === 'failed' || (target.info.status === 'idle' && target.lastResult !== undefined)
        if (finished) {
          if (caller.unread.delete(target.info.id)) this.saveUnread(caller)
          return target.lastResult ?? `${target.info.name} has ended.`
        }
        return new Promise((resolve) => {
          const { name } = target.info
          const finish = (result: string) => {
            clearTimeout(timer)
            target.waiters.delete(finish)
            caller.wakes.delete(wake)
            resolve(result)
          }
          // A message for the waiter comes after this result, so it reads it now rather than when the wait ends (T64).
          const wake = (who: string) => finish(`${name} is still working. ${who} meanwhile: the message follows this result. Act on it, then call wait_for_agent again if you still need ${name}.`)
          const timer = setTimeout(() => finish(`${name} is still working after ${seconds} seconds. Call wait_for_agent again to keep waiting.`), seconds * 1000)
          target.waiters.add(finish)
          caller.wakes.add(wake)
        })
      }
      case 'list_agents': {
        const mine = [...this.agents.values()].filter((agent) => isDescendant(agent, caller))
        const held = [...this.held].filter(([, h]) => h.caller === caller || isDescendant(h.caller, caller))
        if (mine.length + held.length === 0) return 'You have no sub-agents.'
        return JSON.stringify(
          [
            ...mine.map((agent) => ({
              agent_id: agent.info.id,
              name: agent.info.name,
              kind: agent.info.kind,
              status: agent.info.status,
              ...ending(agent),
              parent_id: agent.parent?.info.id,
              writes: !agent.readOnly,
              ...(agent.worktree ? { branch: agent.worktree.branch } : {}),
            })),
            ...held.map(([id, h]) => ({ agent_id: id, name: h.name, status: 'held', parent_id: h.caller.info.id, writes: h.writes, starts_after_merging: this.names(h.after) })),
          ],
          null,
          2,
        )
      }
      case 'send_to_agent':
        return this.sendToAgent(caller, this.reach(caller, args.agent_id), text(args.message))
      case 'get_agent_status':
        return JSON.stringify(this.status(this.reach(caller, args.agent_id)), null, 2)
      case 'stop_agent':
        if (this.held.get(String(args.agent_id))?.caller === caller) return this.cancelHeld(String(args.agent_id), 'you stopped it')
        return this.stopTree(this.reach(caller, args.agent_id))
      case 'ask_user':
        return this.askUser(caller, text(args.question), Array.isArray(args.options) ? args.options.map(text).filter(Boolean) : [])
      case 'create_task': {
        const title = text(args.title)
        if (!title) throw new Error('create_task needs a title')
        const task = this.store.addTask(caller.info.id, { title, ...this.taskFields(caller, args) })
        this.broadcastAgents()
        return JSON.stringify(this.taskView(caller, task), null, 2)
      }
      case 'claim_task':
      case 'release_task':
      case 'transfer_task': {
        const id = text(args.task_id)
        if (this.reservedTasks.has(id) || [...this.held.values()].some(h => h.task === id)) throw new Error('Task reserved')
        const target = tool === 'transfer_task' ? this.reach(caller, args.agent_id) : undefined
        if (target && (!isRunning(target) || target.info.removed || target.stopping || this.switching.has(target.info.id))) throw new Error('Target unavailable')
        const task = this.store.ownership(caller.info.id, id, tool, target?.info.id)
        this.broadcastAgents()
        if (target) {
          try {
            await this.sendToAgent(caller, target, `Task ${id} transferred to you. Check list_tasks and your workspace before continuing.`)
          } catch {
            throw new Error('Ownership transferred, but the target could not be notified. Check list_tasks before retrying.')
          }
        }
        return JSON.stringify(this.taskView(caller, task))
      }
      case 'handoff_history': {
        const handoff = this.store.lastHandoff(caller.info.id)
        if (!handoff) throw new Error('No previous handoff for this agent')
        const entries = this.store.entries(caller.info.id).slice(0, handoff.boundary)
        const scope = args.scope === undefined ? 'all' : oneOf(args.scope, ['all', 'pending'] as const, 'scope')
        return JSON.stringify(historyPage(entries, scope, handoff.checkpointBoundary, Number(args.offset ?? 0), text(args.query)))
      }
      case 'update_task': {
        const id = text(args.task_id)
        const changes: Partial<Omit<Task, 'id'>> = this.taskFields(caller, args, id)
        if (args.title !== undefined) changes.title = text(args.title) || this.fail('A task needs a title')
        if (args.status !== undefined) {
          if (!TASK_STATUSES.includes(args.status as TaskStatus)) throw new Error(`status must be one of: ${TASK_STATUSES.join(', ')}`)
          changes.status = args.status as TaskStatus
        }
        // An agent doesn't know its own agent_id: starting an unassigned task makes it yours, so its cost is measured (T61).
        const before = this.store.tasks(caller.info.id).find((t) => t.id === id)
        if (this.reservedTasks.has(id) || [...this.held.values()].some(h => h.task === id)) throw new Error('Task reserved')
        const owner = before && this.owner(before)
        if (owner && before.status === 'inProgress') {
          // A sub-agent that finished its turn may leave its task open, so whoever started it can close it.
          const mine = owner === caller || (owner.info.status === 'idle' && isDescendant(owner, caller))
          if (!mine || ('assignee' in changes && changes.assignee !== before.assignee)) throw new Error('Only the owner may update active work. Use release_task or transfer_task to change owners.')
        }
        if (changes.status === 'inProgress' && before) {
          if (owner && owner !== caller) throw new Error('Task already assigned')
          const tasks = this.store.tasks(caller.info.id)
          if ((changes.blockedBy ?? before.blockedBy).some(dep => !tasks.some(t => t.id === dep && t.status === 'done'))) throw new Error('Task is blocked')
          if ('assignee' in changes && !changes.assignee) throw new Error('Active work needs an owner')
        }
        if (changes.status === 'inProgress' && args.assignee === undefined && before && !owner) changes.assignee = caller.info.id
        const checkpoint = text(args.checkpoint)
        if (args.checkpoint !== undefined && (!checkpoint || checkpoint.length > 1200 || (changes.status && changes.status !== 'inProgress')))
          throw new Error('Checkpoint requires an active task and 1–1200 characters')
        const task = checkpoint ? this.store.saveProgress(caller.info.id, id, checkpoint, changes)
          : this.store.updateTask(caller.info.id, id, changes)
        if (!task) throw new Error(`no task ${id} in this session's list`)
        this.broadcastAgents()
        return JSON.stringify(this.taskView(caller, task), null, 2)
      }
      case 'list_tasks': {
        const tasks = this.store.tasks(caller.info.id)
        return tasks.length ? JSON.stringify(tasks.map((t) => this.taskView(caller, t, tasks)), null, 2) : "This session's task list is empty."
      }
      default:
        throw new Error(`unknown tool ${tool}`)
    }
  }

  /** spawn_agent's launch, now or once the writers it waits for are merged. */
  private async startChild(caller: Agent, id: string, { kind, name, task, writes, todo, model }: { kind: AgentKind; name: string; task: string; writes: boolean; todo?: Task; model?: string }): Promise<string> {
    const child = await this.launch(kind, name, caller.info.workingDirectory, !writes, caller, undefined, id, model)
    const agent = this.agent(child.id)
    // Stopped while it started: it would outlive the agent it reports to.
    if (caller.stopping || !isRunning(caller)) {
      await agent.session.stop().catch(() => undefined)
      throw new Error('You were stopped while it started, so it was stopped too.')
    }
    try {
      if (todo) this.store.ownership(child.id, todo.id, 'claim_task')
      await agent.session.send({ text: task, author: 'parent' })
    } catch (error) {
      await agent.session.stop().catch(() => undefined)
      if (todo && this.store.tasks(child.id).some(t => t.id === todo.id && t.assignee === child.id && t.status === 'inProgress'))
        this.store.ownership(child.id, todo.id, 'release_task')
      this.broadcastAgents()
      throw error
    }
    const left = agent.origin?.uncommitted ?? 0
    const where = agent.worktree
      ? `It works on its own branch, ${agent.worktree.branch}, in ${agent.info.workingDirectory}. It starts from your last commit, ${agent.origin?.commit}.` +
        (left ? ` Your ${left} uncommitted file${left === 1 ? " isn't" : "s aren't"} in its branch.` : '')
      : writes
        ? 'It works in your folder: yours is not in a git worktree, so it has no branch of its own, and no other writer can work there until it finishes.'
        : 'It is read-only.'
    if (todo) this.broadcastAgents()
    const assigned = todo ? ` It is assigned "${todo.title}", now inProgress; merging its branch marks it done.` : ''
    return `Started sub-agent "${name}" with agent_id ${child.id}. ${where}${assigned} Its result comes back when it finishes: call wait_for_agent, or it is sent to you as a message.`
  }

  /** The agent a task is assigned to, unless that has ended: its task is then anyone's to take or close. */
  private owner(task: Task): Agent | undefined {
    const agent = task.assignee ? this.agents.get(task.assignee) : undefined
    return agent && isRunning(agent) ? agent : undefined
  }

  /** A sub-agent of the caller's, at any depth: the only agents its tools reach (DESIGN §7). The main agent's are every agent in its session. */
  private reach(caller: Agent, id: unknown): Agent {
    if (this.switching.has(String(id))) throw new Error('Handoff in progress')
    const target = this.agents.get(String(id))
    const held = this.held.get(String(id))
    if (held && (held.caller === caller || isDescendant(held.caller, caller))) throw new Error(`${held.name} hasn't started yet: it starts once ${this.names(held.after)} ${held.after.length === 1 ? 'is' : 'are'} merged.`)
    if (!target || !isDescendant(target, caller)) throw new Error(`no sub-agent ${String(id)} of yours`)
    return target
  }

  /** spawn_agent's `after` (T55): the caller's writers, started or held, that aren't merged into its branch yet. */
  private waitsFor(caller: Agent, after: unknown): string[] {
    if (after === undefined || (Array.isArray(after) && after.length === 0)) return []
    if (!Array.isArray(after)) throw new Error('after must be a list of agent ids')
    const own = ownBranch(caller)
    if (!own) throw new Error("You own no branch to merge into, so nothing is merged before it starts: leave out after.")
    const ids = [...new Set(after.map(String))]
    return ids.filter((id) => {
      const held = this.held.get(id)
      if (held?.caller === caller) {
        if (!held.writes) throw new Error(`${held.name} is read-only, so it is never merged: after names writers.`)
        return true
      }
      const dep = this.reach(caller, id)
      const { name } = dep.info
      if (dep.parent !== caller || !dep.worktree) throw new Error(`after names writers you started, each on its own branch: ${name} isn't one.`)
      if (this.store.merges(id).some((m) => m.status === 'merged' && m.targetBranch === own.branch)) return false
      if (dep.info.removed) throw new Error(`${name}'s branch was discarded or merged elsewhere, so it won't be merged into yours.`)
      if (dep.info.status === 'failed') throw new Error(`${name} failed, so it won't hand in its work as it is. Resume it with send_to_agent, or leave it out of after.`)
      return true
    })
  }

  /**
   * The writers a blocked task waits for (T64): for each task it's blocked by that isn't done, the caller's writer on it,
   * started or held. A blocking task with no such writer is refused, with what to do instead.
   */
  private inputsOf(caller: Agent, task: Task): string[] {
    const tasks = this.store.tasks(caller.info.id)
    return task.blockedBy.flatMap((id) => {
      const input = tasks.find((t) => t.id === id)
      if (!input || input.status === 'done') return []
      const needs = `"${task.title}" needs "${input.title}" first`
      const held = [...this.held].find(([, h]) => h.caller === caller && h.task === input.id)
      if (held) return held[1].writes ? [held[0]] : this.fail(`${needs}, and ${held[1].name} does it read-only, so it is never merged: wait for it, then start this task with what it found.`)
      const doer = input.assignee ? this.agents.get(input.assignee) : undefined
      if (doer === caller) return this.fail(`${needs}, which you're doing yourself: finish it, commit and mark it done, then start this one.`)
      if (!doer) return this.fail(`${needs}, which hasn't started. Start it first; then start this one, which is held until that work is merged into your branch.`)
      if (doer.parent !== caller || !doer.worktree || !ownBranch(caller)) return this.fail(`${needs}, and ${doer.info.name} isn't a writer you started, so its work isn't merged into your branch: wait for it, then start this one.`)
      if (doer.info.removed || doer.info.status === 'failed') return this.fail(`${needs}, and ${doer.info.name} ${doer.info.removed ? 'was discarded' : 'failed'}: redo it, or change what this task is blocked by.`)
      return [doer.info.id]
    })
  }

  /** Agents' names, by id, for messages: started agents or held ones. */
  private names(ids: string[]): string {
    const names = ids.map((id) => this.agents.get(id)?.info.name ?? this.held.get(id)?.name ?? id)
    return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  }

  /** Cancels a held launch, and any held on it in turn. Returns what its caller is told. */
  private cancelHeld(id: string, why: string): string {
    const held = this.held.get(id)
    if (!held) return ''
    this.held.delete(id)
    for (const [other, h] of this.held) if (h.after.includes(id)) this.tell(h.caller, `held:${other}`, this.cancelHeld(other, `${held.name}, which it waited for, was cancelled`))
    return `Held sub-agent "${held.name}" (agent_id ${id}) was cancelled, so it never started: ${why}.`
  }

  /** The agent was discarded or failed: launches held on it are cancelled, and their callers told. */
  private failHolds(agent: Agent, why: string): void {
    for (const [id, h] of this.held) if (h.after.includes(agent.info.id)) this.tell(h.caller, `held:${id}`, this.cancelHeld(id, why))
  }

  /**
   * After `child` is merged into `branch` by `caller` (T55): launches held on it start once nothing else holds
   * them, and the caller hears which of its writers still at work branched before this merge.
   */
  private async landed(caller: Agent, child: Agent, branch: string, commit?: string): Promise<string> {
    const notes: string[] = []
    for (const [id, h] of [...this.held]) {
      if (!h.after.includes(child.info.id)) continue
      const say = (text: string) => (h.caller === caller ? notes.push(text) : this.tell(h.caller, `held:${id}`, text))
      if (ownBranch(h.caller)?.branch !== branch) say(this.cancelHeld(id, `${child.info.name} was merged into ${branch}, not your branch`))
      else if (!isRunning(h.caller) || h.caller.stopping) this.cancelHeld(id, 'you were stopped')
      else if ((h.after = h.after.filter((a) => a !== child.info.id)).length === 0) {
        this.held.delete(id)
        say(await h.start().then((started) => `Now that its wait is over: ${started}`, (error: unknown) => `Starting held sub-agent "${h.name}" failed: ${error instanceof Error ? error.message : String(error)}`))
      }
    }
    if (commit) {
      const working = [...this.agents.values()].filter((a) => a.parent === caller && a !== child && !a.info.forkedFrom && a.worktree && !a.info.removed && isRunning(a) && !this.store.report(a.info.id))
      const behind: Agent[] = []
      for (const a of working) if (!(await git(a.worktree!.path, ['merge-base', '--is-ancestor', commit, 'HEAD']).then(() => true, () => false))) behind.push(a)
      if (behind.length)
        notes.push(
          `These writers of yours are still at work on branches started before this merge, so they don't have it: ${behind.map((a) => `${a.info.name} (agent_id ${a.info.id})`).join(', ')}. ` +
            `If one needs this change, tell it with send_to_agent to run git merge ${branch} in its folder and adapt to it.`,
        )
    }
    return notes.map((n) => ` ${n}`).join('')
  }

  private fail(message: string): never {
    throw new Error(message)
  }

  /** send_to_agent: a message to a sub-agent, resumed first if it has ended. Its reply comes back to the sender. */
  private async sendToAgent(caller: Agent, target: Agent, message: string): Promise<string> {
    const { name } = target.info
    if (!message) throw new Error('send_to_agent needs a message')
    const busy = isRunning(target) && target.info.status !== 'idle'
    const body = target.parent === caller ? message : `From ${caller.info.name}:\n\n${message}`
    const now = busy && steers(target)
    const send = (note?: string) => {
      target.lastResult = undefined
      target.replyTo = caller
      const from = target.parent === caller ? `Your parent, ${caller.info.name},` : caller.info.name
      return target.session.send({ text: note ? `${note}\n\n${body}` : body, author: 'parent', ...(now && { steer: messageNote(from, message, target.readOnly) }) })
    }
    let sent: Promise<void> | undefined
    if (!isRunning(target)) {
      if (target.info.removed) throw new Error(`${name}'s branch was merged or discarded and its folder removed, so it takes no more messages. Start a new sub-agent instead.`)
      await this.resume(target)
      await this.bringBack(target, (note) => void (sent = send(note))) // the note goes with the message, so the reply answers the sender
    }
    await (sent ?? send())
    return (
      `Sent to ${name}. ` +
      (now ? 'It is in the middle of a turn: it reads your message at its next step and decides whether it changes its work. ' : busy ? 'It is in the middle of a turn: it reads your message when that turn ends. ' : '') +
      'Its reply comes back to you like a result: call wait_for_agent, or it is sent to you as a message.'
    )
  }

  /** What get_agent_status says about an agent. */
  private status(agent: Agent) {
    const { info, parent, readOnly, worktree, lastResult } = agent
    const report = this.store.report(info.id)
    const merge = this.store.merges(info.id).at(-1)
    const finished = info.status === 'idle' && lastResult !== undefined
    return {
      agent_id: info.id,
      name: info.name,
      kind: info.kind,
      status: info.status,
      meaning: STATUS_MEANING[info.status] + (finished ? ' Its last turn finished: last_result has its result.' : ''),
      parent_id: parent?.info.id,
      writes: !readOnly,
      folder: info.workingDirectory,
      ...(worktree ? { branch: worktree.branch } : {}),
      ...ending(agent),
      sub_agents: [...this.agents.values()].filter((a) => a.parent === agent).map((a) => ({ agent_id: a.info.id, name: a.info.name, status: a.info.status })),
      ...(report ? { report: { goal: report.goal, approach: report.approach, assumptions: report.assumptions.map((a) => a.text) } } : {}),
      ...(merge ? { last_merge: { status: merge.status, into: merge.targetBranch, ...(merge.commit ? { commit: merge.commit } : {}) } } : {}),
      ...(info.pendingMerge ? { waiting_for_review: true } : {}),
      ...(info.removed ? { folder_removed: true } : {}),
      ...(lastResult ? { last_result: lastResult.length > 4000 ? `${lastResult.slice(0, 4000)}…` : lastResult } : {}),
    }
  }

  /** stop_agent: stops the agent and every agent under it, deepest first, so none is left without the agent it reports to. */
  private async stopTree(target: Agent): Promise<string> {
    const tree: Agent[] = []
    const running = () => [target, ...[...this.agents.values()].filter((a) => isDescendant(a, target))].filter((a) => isRunning(a) && !tree.includes(a))
    for (const agent of running()) agent.stopping = true
    // Again until none is left: a sub-agent that was starting meanwhile shows up once it has.
    for (let left = running(); left.length; left = running()) {
      for (const agent of left.sort((a, b) => depth(b) - depth(a))) {
        agent.stopping = true
        tree.push(agent)
        await agent.session.stop().catch(() => undefined)
      }
    }
    tree.sort((a, b) => depth(a) - depth(b))
    for (const [id, h] of this.held) if (h.caller === target || isDescendant(h.caller, target)) this.cancelHeld(id, 'its caller was stopped')
    const others = tree.filter((a) => a !== target).map((a) => a.info.name)
    if (tree.length === 0) return `${target.info.name} and its sub-agents had already ended.`
    return (
      `Stopped ${tree.includes(target) ? target.info.name : `${target.info.name}'s sub-agents`}` +
      (others.length && tree.includes(target) ? `, and its sub-agents ${others.join(', ')}` : others.length ? ` ${others.join(', ')}` : '') +
      '. Their branches and folders are kept: you can still merge or discard them, and send_to_agent resumes one.'
    )
  }

  private async command(agent: Agent, args: Record<string, unknown>, socket: Socket): Promise<string> {
    const { command } = args
    const adapter = this.adapters[agent.info.kind]
    if (!midTurn(agent.info.status) || agent.readOnly || !adapter?.managedCommands) throw new Error('Shell commands unavailable for this agent')
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new Error('Expected a shell command')
    const cwd = realpathSync(agent.info.workingDirectory)
    const { seconds, wait, reason } = commandOptions(command, args)
    const key = hash(command.trim())
    const failures = (agent.failures ??= new Map<string, number>())
    const checkBudget = () => {
      const count = failures.get(key) ?? 0
      if (count === Infinity) throw new Error('Quota exhausted for this command. Do not retry it this turn.')
      if (count >= 3) throw new Error('This command failed three times this turn. Stop retrying and report the failure or change the approach.')
    }
    checkBudget()
    const spec = commandPlan(command)
    const id = ASK + 'command-' + randomUUID()
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const timer = setTimeout(cancel, ASK_SECONDS * 1000)
    socket.once('close', cancel)
    const running = { controller, output: '' }
    const commands = (agent.commands ??= new Map())
    commands.set(id, running)
    const publish = (output: string) => {
      running.output = output
      for (const watcher of agent.watchers) watcher.send({ type: 'commandOutput', agent: agent.info.id, id, output })
    }
    let temp: string | undefined
    try {
      let network = false
      if (spec.approval) {
        const summary = wait ? `${spec.summary} · ${wait} requested` : spec.summary
        const inputJSON = JSON.stringify({ cwd, command, timeout_seconds: seconds, ...(wait && { wait_reason: reason }) })
        const answer = await this.approval(agent, id, { type: 'permission', tool: 'run_command', managedCommand: true, summary, inputJSON }, controller.signal)
        if (answer?.type !== 'allow') throw new Error('Command denied or withdrawn')
        network = answer.network === true && !answer.forSession
      }
      checkBudget()
      try {
        temp = spec.approval ? await this.temp?.open(agent.info.id).catch((error: unknown) => void console.error(`No disk for temporary files: ${String(error)}`)) : undefined
        const result = await runCommand({ ...spec, network }, cwd, controller.signal, publish, seconds, rootOf(agent).project, temp)
        if (failures.get(key) !== Infinity) failures.delete(key)
        return result
      } catch (error) {
        if (!controller.signal.aborted) failures.set(key, error instanceof QuotaError ? Infinity : (failures.get(key) ?? 0) + 1)
        throw error
      }
    } finally {
      clearTimeout(timer)
      socket.off('close', cancel)
      commands.delete(id)
      if (running.output) publish('')
      if (temp) void stopLeftovers(temp, () => commands.size > 0).catch(() => undefined)
    }
  }

  /** A permission card in the agent's chat, for something agentd does itself. Undefined when it's withdrawn: `signal`, or the end of the turn. */
  private approval(agent: Agent, id: string, kind: RequestKind, signal: AbortSignal): Promise<Answer | undefined> {
    return new Promise((resolve) => {
      const withdraw = () => finish()
      const finish = (answer?: Answer) => {
        if (!agent.asks.delete(id)) return
        signal.removeEventListener('abort', withdraw)
        if (answer) agent.answers.set(id, answer)
        this.emit(agent, { type: 'requestResolved', id })
        resolve(answer)
      }
      signal.addEventListener('abort', withdraw, { once: true })
      agent.asks.set(id, finish)
      this.emit(agent, { type: 'request', request: { id, kind } })
    })
  }

  /** github: what the call would do, then your approval of exactly that, then doing it. */
  private async github(agent: Agent, args: Record<string, unknown>, socket: Socket): Promise<string> {
    if (agent.readOnly || agent.parent) throw new Error('github is for main agents that can write. A sub-agent hands its work in with submit_work.')
    const controller = new AbortController()
    const cancel = () => controller.abort()
    socket.once('close', cancel)
    const timer = setTimeout(cancel, GITHUB_SECONDS * 1000)
    try {
      const plan = await githubPlan(agent.project ?? agent.info.workingDirectory, agent.info.workingDirectory, args)
      // The turn may have ended meanwhile: a card then would outlive it.
      if (controller.signal.aborted || !midTurn(agent.info.status)) throw new Error('Your turn ended, so nothing was done.')
      const answer = await this.approval(agent, GITHUB_ASK + randomUUID(), { type: 'permission', tool: 'github', everyTime: true, summary: plan.summary, inputJSON: JSON.stringify(plan.details) }, controller.signal)
      if (answer?.type !== 'allow') throw new Error("The user didn't allow it, so nothing was done on GitHub. Don't try again unless they ask.")
      return await plan.run()
    } finally {
      clearTimeout(timer)
      socket.off('close', cancel)
    }
  }

  /** ask_user: a question card in the agent's chat. Waits for the answer, up to ASK_SECONDS or the end of the agent's turn. */
  private askUser(agent: Agent, question: string, options: string[]): Promise<string> {
    if (!question) throw new Error('ask_user needs a question')
    const id = `${ASK}${randomUUID()}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(), ASK_SECONDS * 1000)
      const finish = (answer?: Answer) => {
        clearTimeout(timer)
        if (!agent.asks.delete(id)) return
        if (answer) agent.answers.set(id, answer)
        this.emit(agent, { type: 'requestResolved', id })
        resolve(
          answer?.type === 'answers'
            ? `The user answered: ${answer.answers[0]}`
            : 'The user has not answered, and the question was withdrawn. Carry on with your best judgement and say what you assumed, or ask again later.',
        )
      }
      agent.asks.set(id, finish)
      this.emit(agent, { type: 'request', request: { id, kind: { type: 'question', questions: [{ text: question, options: options.map((label) => ({ label })), multiSelect: false }] } } })
    })
  }

  /** The assignee and blocked_by of create_task and update_task, checked: an agent the caller reaches, and tasks in its list. */
  private taskFields(caller: Agent, args: Record<string, unknown>, self?: string): Partial<Pick<Task, 'notes' | 'assignee' | 'blockedBy' | 'size'>> {
    const fields: Partial<Pick<Task, 'notes' | 'assignee' | 'blockedBy' | 'size'>> = {}
    if (args.notes !== undefined) fields.notes = text(args.notes) || undefined
    if (args.size !== undefined) fields.size = oneOf(args.size, TASK_SIZES, 'size')
    const me = (id: string) => id === caller.info.id || id === 'me'
    if (args.assignee !== undefined) fields.assignee = text(args.assignee) ? (me(text(args.assignee)) ? caller : this.reach(caller, args.assignee)).info.id : undefined
    if (args.blocked_by !== undefined) {
      if (!Array.isArray(args.blocked_by)) throw new Error('blocked_by must be a list of task ids')
      const tasks = new Map(this.store.tasks(caller.info.id).map((t) => [t.id, t]))
      const ids = [...new Set(args.blocked_by.map(text))]
      for (const id of ids) if (!tasks.has(id)) throw new Error(`no task ${id} in this session's list`)
      // A task waiting on itself, directly or through others, would never start.
      const waitsOn = (id: string, seen = new Set<string>()): boolean => id === self || (!seen.has(id) && (seen.add(id), (tasks.get(id)?.blockedBy ?? []).some((b) => waitsOn(b, seen))))
      if (self && ids.some((id) => waitsOn(id))) throw new Error('blocked_by would make the task wait for itself')
      fields.blockedBy = ids
    }
    return fields
  }

  /** A task as the task tools show it: the assignee's name, and which of the tasks it's blocked by aren't done yet. */
  private taskView(caller: Agent, task: Task, tasks = this.store.tasks(caller.info.id)) {
    const assignee = task.assignee ? this.agents.get(task.assignee) : undefined
    const open = task.blockedBy.filter((id) => tasks.find((t) => t.id === id)?.status !== 'done')
    return {
      task_id: task.id,
      title: task.title,
      status: task.status,
      ...(task.notes ? { notes: task.notes } : {}),
      ...(task.assignee ? { assignee: { agent_id: task.assignee, name: assignee?.info.name } } : {}),
      ...(task.blockedBy.length ? { blocked_by: task.blockedBy, waiting_for: open } : {}),
    }
  }

  private async handle(connection: Connection, request: UiRequest): Promise<unknown> {
    switch (request.type) {
      case 'hello':
        return {
          stamp: this.stamp,
          kinds: this.kinds(),
          labels: Object.fromEntries(this.kinds().map((kind) => [kind, this.adapters[kind]!.label])),
          runnerProtocol: RUNNER_PROTOCOL,
          running: [...this.agents.values()].filter(isRunning).length,
        } satisfies AgentdHello
      case 'launch':
        return this.launch(request.kind, request.name, request.workingDirectory, request.readOnly ?? false, undefined, request.git)
      case 'providerChoice': {
        const agent = this.agent(request.agent)
        const { info } = agent
        const issue = info.providerIssue
        if (!issue || issue.id !== request.issue) throw new Error('This provider warning is no longer active.')
        if (request.choice === 'dismiss' || request.choice === 'stop') {
          delete info.providerIssue
          this.broadcastAgents()
          if (request.choice === 'stop' && midTurn(info.status)) await agent.session.interrupt()
          return
        }
        if (!issue.alternatives.includes(request.choice)) throw new Error('CLI unavailable')
        const active = this.store.tasks(info.id).filter(t => t.assignee === info.id && t.status === 'inProgress')
        const task = active[0]?.id
        await this.handoff(agent, task, request.choice)
        return
      }
      case 'handoff':
        return this.handoff(this.agent(request.agent), request.task, request.kind)
      case 'models':
        return this.models()
      case 'setModel':
        await this.switching.get(request.agent)
        return this.setModel(this.agent(request.agent), request.kind, String(request.model), request.effort === undefined ? undefined : String(request.effort))
      case 'send': {
        await this.switching.get(request.agent) // a message during a handoff is for the CLI it ends up on
        const agent = this.agent(request.agent)
        const { next } = agent.info
        if (next && !midTurn(agent.info.status)) {
          const ended = !isRunning(agent)
          await this.handoff(agent, undefined, next.kind, 'manual', { ...next, text: request.text })
          if (ended) await this.bringBack(agent, (note) => note && this.tell(agent, 'restart', note))
          return
        }
        if (!isRunning(agent)) await this.resumeChat(agent) // your message to an ended chat resumes it first
        // Mid-turn it waits in the runner until the turn ends, so the chat shows it as queued till then.
        const queued = agent.info.status !== 'idle' && (agent.info.queued ??= [])
        if (queued) {
          queued.push(request.text)
          this.broadcastAgents()
        }
        return agent.session.send({ text: request.text, author: 'user', steer: steerNote(agent, request.text) }).catch((error: unknown) => {
          if (queued && this.unqueue(agent, request.text)) this.broadcastAgents()
          throw error
        })
      }
      case 'respond': {
        const agent = this.agent(request.agent)
        const ask = agent.asks.get(request.request)
        if (ask) {
          if (agent.commands?.has(request.request) || request.request.startsWith(GITHUB_ASK)) {
            if (request.answer.type !== 'allow' && request.answer.type !== 'deny') throw new AgentError('answerDoesNotMatchRequest', 'Allow or deny this.')
            return ask(request.answer)
          }
          if (request.answer.type !== 'answers' || request.answer.answers.length !== 1) throw new AgentError('answerDoesNotMatchRequest', 'Answer the question with one answer.')
          return ask(request.answer)
        }
        // Recorded first: the session may emit requestResolved before respond returns.
        const first = !agent.answers.has(request.request)
        if (first) agent.answers.set(request.request, request.answer)
        return agent.session.respond(request.request, request.answer).catch((error: unknown) => {
          if (first) agent.answers.delete(request.request)
          throw error
        })
      }
      case 'interrupt': {
        const agent = this.agent(request.agent)
        for (const command of agent.commands?.values() ?? []) command.controller.abort()
        return agent.session.interrupt()
      }
      case 'stop':
        return this.agent(request.agent).session.stop()
      case 'fork':
        return this.fork(this.agent(request.agent), request.message, request.text, request.worktree)
      case 'mergeSession': {
        const { project, sessionBranch, info } = this.agent(request.agent)
        if (!project || !sessionBranch || !this.worktrees) throw new AgentError('notSupported', `${info.name} has no session branch`)
        return this.worktrees.mergeSession(project, sessionBranch.branch, sessionBranch.worktree)
      }
      case 'projectSettings': {
        const project = this.projectOf(this.agent(request.agent))
        return { project, script: this.store.setupScript(project), review: this.store.projectReview(project) } satisfies ProjectSettings
      }
      case 'setProjectSettings': {
        const project = this.projectOf(this.agent(request.agent))
        this.store.setSetupScript(project, String(request.script))
        return this.store.setProjectReview(project, request.review === true)
      }
      case 'allowTools': {
        const agent = this.agent(request.agent)
        const tools = [...new Set(request.tools.map(String))]
        this.store.setAllowedTools(agent.info.id, tools)
        const root = rootOf(agent)
        if (tools.length) root.info.allowed = tools
        else delete root.info.allowed
        for (const other of this.agents.values()) if (rootOf(other) === root) for (const { request: open } of other.info.requests ?? []) this.autoAllow(other, open)
        return this.broadcastAgents()
      }
      case 'setReview': {
        const { info } = this.agent(request.agent)
        info.review = request.on === true
        this.store.setReview(info.id, info.review)
        return this.broadcastAgents()
      }
      case 'files':
        return this.files(this.known(request.agent), Array.isArray(request.folders) ? request.folders.map(String) : [])
      case 'history':
        return this.history(this.known(request.agent))
      case 'discardInfo':
        return this.discardInfo(this.agent(request.agent))
      case 'discard':
        return this.discard(this.agent(request.agent))
      case 'reviewDiff':
        return this.reviewDiff(String(request.merge))
      case 'search': {
        const query = String(request.query ?? '').trim()
        return query ? this.store.search(query) : []
      }
      case 'team': {
        let root = this.known(String(request.agent))
        while (root.parent) root = root.parent
        const members = [root, ...[...this.agents.values()].filter((a) => isDescendant(a, root))]
        const info = members.map((a) => ({ id: a.info.id, name: a.info.name, parent: a.parent?.info.id }))
        return teamLog(this.store.teamEvents(info.map((m) => m.id)), info)
      }
      case 'review':
        return this.review(String(request.merge), String(request.report), request.approve === true, String(request.feedback ?? ''), Array.isArray(request.rejected) ? request.rejected.map(Number) : [])
      case 'watch': {
        const agent = this.known(request.agent)
        agent.watchers.add(connection)
        connection.send({ type: 'backlog', agent: request.agent, entries: this.store.entries(request.agent) })
        for (const [id, { output }] of agent.commands ?? []) {
          if (output) connection.send({ type: 'commandOutput', agent: request.agent, id, output })
        }
        return
      }
      case 'openTerminal': {
        // A setup terminal (I2) is found by its id in tmux; an agent's by its window.
        const setup = String(request.agent).startsWith(SETUP_TERMINAL_PREFIX)
        const target = setup ? await this.windowOf(request.agent) : this.agent(request.agent).window
        if (!target || !this.tmux) throw new AgentError('notSupported', setup ? 'This setup terminal has closed' : `${this.agent(request.agent).info.name} has no terminal`)
        await connection.terminals.get(request.agent)?.close()
        let view: PaneView | undefined // stays undefined if opening fails
        view = await PaneView.open(
          this.tmux,
          target,
          request.cols,
          request.rows,
          (bytes) => connection.send({ type: 'terminal', agent: request.agent, data: bytes.toString('base64') }),
          () => void (view && connection.terminals.get(request.agent) === view && connection.terminals.delete(request.agent)),
        )
        connection.terminals.set(request.agent, view)
        return
      }
      case 'terminalInput':
        return connection.terminals.get(request.agent)?.input(Buffer.from(String(request.data)))
      case 'resizeTerminal':
        return connection.terminals.get(request.agent)?.resize(request.cols, request.rows)
      case 'closeTerminal': {
        const view = connection.terminals.get(request.agent)
        connection.terminals.delete(request.agent)
        return view?.close()
      }
      case 'tools':
        return this.toolsHost().report()
      case 'rescanTools':
        return this.toolsHost().rescan()
      case 'setToolOverride':
        return this.toolsHost().setOverride(request.tool, request.path === null || request.path === undefined || request.path === '' ? null : String(request.path))
      case 'doctor':
        return this.doctorHost().run(request.rescan === true)
      case 'cliUpdates':
        return this.doctorHost().updates(request.check === true)
      case 'setGeminiKey':
        return this.doctorHost().setGeminiKey(String(request.key))
      case 'runFix':
        return this.runFix(String(request.check), String(request.action))
      case 'closeSetup':
        for (const window of (await this.tmux?.windows()) ?? []) if (window.agentID?.startsWith(SETUP_TERMINAL_PREFIX)) await this.tmux!.killWindow(window.id).catch(() => undefined)
        return
      case 'quit':
        // The agents keep running in tmux; the next agentd reattaches them.
        setImmediate(this.onQuit)
        return
    }
  }

  private agent(id: string): Agent {
    if (this.switching.has(id)) throw new Error('Handoff in progress')
    return this.known(id)
  }

  private known(id: string): Agent {
    const agent = this.agents.get(id)
    if (!agent) throw new Error(`unknown agent ${id}`)
    return agent
  }

  /** The project folder (yours) that the agent's chat was started in. */
  private projectOf(agent: Agent): string {
    while (agent.parent) agent = agent.parent
    if (!agent.project) throw new AgentError('notSupported', `${agent.info.name} has no project folder`)
    return agent.project
  }

  /**
   * Starts an agent in `folder`. A main agent (no parent) in a git repository gets a session branch and
   * runs in its worktree (T23). A writing sub-agent started in one of the app's worktrees gets a branch
   * and worktree of its own (T24), also when its parent is read-only and shares a worktree itself. One
   * started in your own folder (a chat from before T23, or outside git) shares that folder.
   */
  private async launch(kind: AgentKind, name: string, folder: string, readOnly: boolean, parent?: Agent, git?: 'ask' | 'init', id: string = randomUUID(), model?: string): Promise<AgentInfo> {
    const adapter = this.adapters[kind]
    if (!adapter) throw new AgentError('launchFailed', `${kind} is not available`)
    if (!parent && git && this.worktrees && !(await this.worktrees.canBranch(folder))) {
      if (git === 'ask') throw new AgentError('notGitRepo', `${folder} has no git commit to start branches from`)
      await this.worktrees.initRepo(folder)
    }
    const token = randomBytes(16).toString('hex')
    const branch = parent ? undefined : await this.worktrees?.startSession(folder, id)
    // Only from one of the app's worktrees: a writer started in your own folder (a chat from before T23) shares it, as before.
    const own = parent && !readOnly && this.worktrees?.holds(folder) ? await this.worktrees.create(folder, name, id) : undefined
    const tree = branch ?? own
    const workingDirectory = tree?.directory ?? folder
    const yours = parent ? this.projectOf(parent) : folder
    const session = await this.startIn(tree, yours, () =>
      adapter.launch({ agentID: id, name, workingDirectory, readOnly, model, instructions: instructionsFor(readOnly, adapter.capabilities.has('steer'), parent, own), agentToken: token }),
    )
    const sessionBranch = branch && { base: branch.baseBranch, branch: branch.branch, worktree: branch.path }
    const project = parent ? undefined : folder
    const worktree = own && { branch: own.branch, path: own.path }
    const row = { id, kind, name, workingDirectory, project, sessionBranch, worktree, readOnly, model, token, parentID: parent?.info.id }
    return this.register(row, session, adapter, parent, own && { commit: own.startsFrom, uncommitted: own.uncommitted })
  }

  /** Runs the project's setup script in a new worktree, then starts its agent. If either fails, the worktree goes: nothing of the agent's is in it yet. */
  private async startIn(tree: Worktree | undefined, project: string, start: () => Promise<AgentSession>): Promise<AgentSession> {
    const script = tree ? this.store.setupScript(project) : ''
    try {
      if (script) await runSetup(tree!.directory, script, project)
      return await start()
    } catch (error) {
      if (tree) await this.worktrees!.remove(tree, { discard: true }).catch(() => undefined)
      throw error
    }
  }

  /**
   * A new chat holding the agent's conversation up to and including its message `message` (T30), cut by
   * the adapter, then sent `text`: your edited message (T31). Without `message` it starts a new session, for
   * your first message. The fork keeps the original's role and place in the tree, and follows the worktree
   * rules (T32): a forked main agent gets a session branch of its own, from the original's; a forked writer
   * gets a branch of its own, from the original's last commit, or from its parent's folder once the
   * original's branch is gone. A reader shares its folder, as before.
   */
  private async fork(original: Agent, message?: string, text?: string, place: 'same' | 'new' = 'new'): Promise<AgentInfo> {
    const { name: from } = original.info
    if (message === undefined && !text?.trim()) throw new Error('Give a message to fork at, or the text to start with')
    const entries = message === undefined ? [] : cut(this.store.entries(original.info.id), message)
    // A message from before a handoff is in the CLI session that wrote it, so the fork starts from that one.
    const { kind, ref, model, effort } = (message !== undefined && this.store.sessionBefore(original.info.id, entries.length)) || { kind: original.info.kind, ref: original.session.ref, model: original.info.model, effort: original.info.effort }
    const adapter = this.adapters[kind]
    if (!adapter) throw new AgentError('launchFailed', `${kind} is not available`)
    if (message !== undefined && !canFork(adapter.capabilities)) throw new AgentError('notSupported', `${from} can't be forked`)
    const { readOnly, parent, project } = original
    const id = randomUUID()
    const token = randomBytes(16).toString('hex')
    const name = `${from} (fork)`
    let { sessionBranch } = original
    let own: (Worktree & { startsFrom: string; uncommitted: number }) | undefined
    let tree: Worktree | undefined
    const at = message === undefined ? undefined : await this.filesAt(original, message)
    if (place === 'same') {
      if (!original.readOnly && original.info.handoff?.task) throw new Error('Use a new worktree for a parallel writer after handoff')
      // Shares the original's branch and folder, files as they are now.
      if (original.worktree && original.info.removed) throw new AgentError('notSupported', `${from}'s branch was merged or discarded, so there's no worktree to share. Fork it into a new worktree.`)
    } else if (this.worktrees && sessionBranch) {
      const branch = await this.worktrees.startSession(sessionBranch.worktree, id, at)
      tree = branch
      if (branch) sessionBranch = { base: sessionBranch.base, branch: branch.branch, worktree: branch.path }
    } else if (this.worktrees && original.worktree && parent) {
      tree = own = await this.worktrees.create(original.info.removed ? parent.info.workingDirectory : original.info.workingDirectory, name, id, at)
    }
    const workingDirectory = tree?.directory ?? original.info.workingDirectory
    const worktree = place === 'same' ? original.worktree : own && { branch: own.branch, path: own.path }
    const config = { agentID: id, name, workingDirectory, readOnly, model, effort, instructions: instructionsFor(readOnly, adapter.capabilities.has('steer'), parent, worktree), agentToken: token, history: entries.map(({ event }) => event) }
    const session = await this.startIn(tree, tree ? this.projectOf(original) : '', () =>
      message === undefined ? adapter.launch(config) : adapter.fork(ref, message, config),
    )
    const row = { id, kind, name, workingDirectory, project, sessionBranch, worktree, readOnly, model, effort, token, parentID: parent?.info.id, fork: { agent: original.info.id, message, entries } }
    const info = await this.register(row, session, adapter, parent, own && { commit: own.startsFrom, uncommitted: own.uncommitted })
    if (text?.trim()) await session.send({ text, author: 'user' })
    return info
  }

  /** The files in the original's folder when `message` finished, if they were snapshotted and git still has them. */
  private async filesAt(original: Agent, message: string): Promise<Snapshot | undefined> {
    const at = this.store.snapshot(original.info.id, message)
    if (!at || !this.worktrees) return undefined
    const has = (sha: string) => git(this.projectOf(original), ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false)
    if (await has(at.files)) return at
    return (await has(at.head)) ? { head: at.head, files: at.head } : undefined // its uncommitted files went with its branch
  }

  /** Snapshots the files in the agent's folder, after any snapshot still being taken. */
  private snapshot(agent: Agent): Promise<Snapshot | undefined> {
    const folder = snapshotted(agent)
    const take = () => (folder && existsSync(folder) ? snapshot(folder, snapshotRef(agent.info.id)) : undefined)
    return (agent.files = (agent.files ?? Promise.resolve(undefined)).then(take).catch(() => undefined))
  }

  /** Records a new agent and follows its session. */
  private async register(row: Omit<NewAgent, 'sessionRef' | 'tmuxWindow'>, session: AgentSession, adapter: AgentAdapter, parent?: Agent, origin?: Agent['origin']): Promise<AgentInfo> {
    const { id, name, kind, workingDirectory, readOnly, project, sessionBranch, worktree, token } = row
    const window = await this.windowOf(id)
    const info: AgentInfo = { id, name, kind, workingDirectory, status: 'idle', capabilities: [...adapter.capabilities], parent: parent?.info.id }
    if (window) info.attachCommand = this.attachCommand(window)
    if (sessionBranch) info.sessionBranch = sessionBranch.branch
    if (worktree) info.branch = worktree.branch
    if (row.fork) info.forkedFrom = row.fork.agent
    if (row.model) info.model = row.model
    if (row.effort) info.effort = row.effort
    this.store.addAgent({ ...row, tmuxWindow: window, sessionRef: session.ref })
    const agent: Agent = {
      ...{ info, session, readOnly, window, parent, project, sessionBranch, worktree, origin },
      ...{ watchers: new Set(), answers: new Map(), turnText: new Map(), calls: [], waiters: new Set(), wakes: new Set(), unread: new Map(), tracker: new AgentStatusTracker(), asks: new Map() },
    }
    // A fork counts the conversation it starts with, as it will after a restart, when that comes from the store.
    for (const { event, at = 0 } of row.fork?.entries ?? []) trackSpent(agent, event, at)
    this.agents.set(id, agent)
    this.byToken.set(hash(token), agent)
    this.broadcastAgents()
    agent.drained = this.pump(agent)
    return info
  }

  /**
   * merge_agent (DESIGN §6): merges a sub-agent's branch into the branch the caller owns, with the
   * sub-agent's completion report as the commit message. The main agent owns the session branch and may
   * merge any agent under it; a writer owns its own branch and merges its direct sub-agents; a reader
   * owns none. With review on (T28) the merge waits for the user instead, and the caller hears their decision.
   */
  private async mergeAgent(caller: Agent, id: string): Promise<string> {
    const child = this.reach(caller, id)
    const name = child.info.name
    const own = ownBranch(caller)
    if (!own || !this.worktrees)
      throw new Error(
        caller.readOnly
          ? "You're read-only, so you own no branch to merge into. Pass its report on in your result: the main agent decides whether to merge it."
          : 'You have no branch of your own to merge into.',
      )
    if (caller.parent && child.parent !== caller) throw new Error(`${name} isn't your direct sub-agent: the agent that started it merges it`)
    const report = await this.mergeable(child)
    if (child.info.pendingMerge) return `${name} is already waiting for the user's review, which shows its latest report.`
    // A branch already merged (its folder kept for untracked files) has nothing to review: runMerge says so.
    if (this.reviewed(child) && Number(await git(own.path, ['rev-list', '--count', `HEAD..${child.worktree!.branch}`])) > 0) {
      const pending = { child: id, targetBranch: own.branch, by: caller.info.id, report: report.id }
      this.showReview({ id: this.store.addMerge(id, { ...pending, status: 'pendingReview' }), ...pending })
      this.broadcastAgents()
      return `${name}'s merge into ${own.branch} is waiting for the user's review. Their decision comes to you as a message; carry on meanwhile.`
    }
    const outcome = await this.runMerge(child, own, report, !caller.readOnly)
    if (outcome.status) this.store.addMerge(id, { targetBranch: own.branch, status: outcome.status, commit: outcome.commit })
    if (outcome.failed) throw new Error(outcome.text)
    return outcome.text + (await this.removeMerged(child, own)) + (await this.landed(caller, child, own.branch, outcome.commit))
  }

  /**
   * After its branch is merged (T29) the agent's work is done: it stops, and its worktree and branch are
   * removed, unless its folder still holds files git doesn't have. Those are kept until the user discards them.
   */
  private async removeMerged(child: Agent, own: { branch: string; path: string }): Promise<string> {
    const { name } = child.info
    const all = [child, ...this.sharers(child)]
    for (const agent of all) if (isRunning(agent)) await agent.session.stop().catch(() => undefined)
    const shared = all.length > 1 ? ` ${this.names(all.slice(1).map((a) => a.info.id))} shared its worktree, so stopped too.` : ''
    const repo = await mainCheckout(own.path)
    try {
      await this.worktrees!.remove({ repo, ...child.worktree! }, { into: own.branch })
    } catch {
      return ` ${name}'s work is done, so it was stopped. Its folder was kept because it holds files git doesn't track, until the user discards it.${shared}`
    }
    await this.dropWorktree(repo, all)
    return ` ${name}'s work is done, so it was stopped, and its branch and folder were removed.${shared}`
  }

  /** Other agents on the same branch and folder: forks into the same worktree. */
  private sharers(agent: Agent): Agent[] {
    const path = agent.worktree?.path
    return path ? [...this.agents.values()].filter((a) => a !== agent && a.worktree?.path === path && !a.info.removed) : []
  }

  /** The agents' branch and folder are gone: so are the snapshots of their files. */
  private async dropWorktree(repo: string, agents: Agent[]): Promise<void> {
    for (const agent of agents) {
      Object.assign(agent.info, { branch: undefined, removed: true })
      await git(repo, ['update-ref', '-d', snapshotRef(agent.info.id)]).catch(() => undefined) // none taken
      await this.temp?.remove(agent.info.id).catch(() => undefined) // goes when the Mac restarts
    }
    this.broadcastAgents()
  }

  /** The agent's branch and worktree, to discard. */
  private async discardable(agent: Agent): Promise<{ repo: string; branch: string; path: string }> {
    if (!agent.worktree || agent.info.removed || !this.worktrees) throw new Error(`${agent.info.name} has no branch to discard`)
    return { repo: await mainCheckout(this.projectOf(agent)), ...agent.worktree }
  }

  private async files(agent: Agent, folders: string[]): Promise<AgentFiles> {
    const { name, workingDirectory } = agent.info
    if (!existsSync(workingDirectory)) throw new Error(`${name}'s folder is gone: ${workingDirectory}`)
    const own = branchOf(agent)
    // The files still show when git can't say what changed, say because the branch was deleted by hand; the Git view tells you.
    const changes = own ? branchStart(workingDirectory, own.branch, own.base).then((start) => changedSince(workingDirectory, start)).catch(() => []) : []
    const temp = this.temp?.find(agent.info.id)
    const [inTemp, inProject] = [folders.filter((path) => isAbsolute(path)), folders.filter((path) => !isAbsolute(path))]
    const tempFolders = temp ? Object.entries(await listFolders(temp, ['', ...inTemp.map((path) => relative(temp, path))])) : []
    return {
      folders: { ...(await listFolders(workingDirectory, inProject)), ...Object.fromEntries(tempFolders.map(([path, list]) => [join(temp!, path), list])) },
      changes: await changes,
      ...(tempFolders[0]?.[1].length && { temp }),
    }
  }

  private async history(agent: Agent): Promise<SessionHistory> {
    const session = sessionOf(agent)
    const { sessionBranch, project, info } = session
    if (!sessionBranch) throw new AgentError('notSupported', `${info.title ?? info.name} has no branch of its own: its folder isn't in a git repository`)
    const subs = [...this.agents.values()].filter((a) => a.worktree && !a.info.removed && sessionOf(a) === session)
    return sessionHistory(sessionBranch, project ?? info.workingDirectory, [...new Set(subs.map((a) => a.worktree!.branch))])
  }

  private async discardInfo(agent: Agent): Promise<DiscardInfo> {
    const tree = await this.discardable(agent)
    return { branch: tree.branch, ...(await this.worktrees!.unsaved(tree)) }
  }

  /** Discards the agent's branch at the user's word (T29): it stops, and its worktree and branch go, whatever they hold. Its parent is told. */
  private async discard(agent: Agent): Promise<string> {
    const tree = await this.discardable(agent)
    const all = [agent, ...this.sharers(agent)]
    for (const one of all) if (isRunning(one)) await one.session.stop().catch(() => undefined)
    await this.worktrees!.remove(tree, { discard: true })
    for (const one of all) {
      const { name } = one.info
      const pending = one.info.pendingMerge
      if (pending) {
        this.store.setMerge(pending.id, { status: 'rejected', feedback: 'Discarded by the user' })
        this.reviews.delete(pending.id)
      }
      one.info.pendingMerge = undefined
      this.settleTasks(one, 'failed')
      this.failHolds(one, `the user discarded ${name}'s branch`)
      // A fork is yours: its parent didn't start it, so isn't told.
      if (one.parent && !one.info.forkedFrom) this.tell(one.parent, `discard:${one.info.id}`, `The user discarded ${name}'s branch, ${tree.branch}: its work is gone and it has ended. Don't wait for it or merge it.`)
    }
    await this.dropWorktree(tree.repo, all)
    const shared = all.length > 1 ? `, which ${this.names(all.slice(1).map((a) => a.info.id))} shared too` : ''
    return `Discarded ${agent.info.name}'s branch ${tree.branch} and its folder${shared}.`
  }

  /**
   * At submit_work (T56): a writer's branch must merge cleanly into its parent's as it is now, so the parent
   * never gets a report for work it can't merge. merge_agent checks again, since the parent's branch may move.
   */
  private async mergesCleanly(writer: Agent): Promise<void> {
    const into = writer.parent && ownBranch(writer.parent)
    if (!into || !writer.worktree || writer.info.removed || !this.worktrees) return
    const conflicts = await this.worktrees.conflicts(writer.worktree.path, into.branch, writer.worktree.branch)
    if (!conflicts?.length) return // clean, or a git too old to tell: merge_agent finds out
    throw new Error(
      `Your report wasn't handed in: your branch conflicts with ${into.branch}, which has changed since you started, in:\n${conflicts.join('\n')}\n` +
        `Run git merge ${into.branch} in your folder, resolve the conflicts, commit, and call submit_work again.`,
    )
  }

  /** What merging an agent needs: its own branch, no turn running, a report, and no uncommitted changes to tracked files. Returns the report. */
  private async mergeable(child: Agent): Promise<Report> {
    const name = child.info.name
    if (!child.worktree) throw new Error(`${name} has no branch to merge: ${child.readOnly ? 'it is read-only' : 'it works in your folder'}`)
    if (child.info.removed) throw new Error(`${name}'s branch was already merged or discarded, and its folder removed.`)
    if (['running', 'waitingInput', 'waitingPermission'].includes(child.info.status)) throw new Error(`${name} is still working: wait for it first`)
    const busy = this.sharers(child).find((a) => ['running', 'waitingInput', 'waitingPermission'].includes(a.info.status))
    if (busy) throw new Error(`${busy.info.name} is still working on ${name}'s branch, in the same folder: wait until it finishes`)
    const report = this.store.report(child.info.id)
    if (!report) throw new Error(`${name} has no completion report, so its branch can't be merged. Ask it to commit its work and call submit_work.`)
    // Changes to tracked files block the merge. Untracked files, often build output like __pycache__/, don't: runMerge names them.
    const leftover = existsSync(child.worktree.path) ? await git(child.worktree.path, ['status', '--porcelain', '--untracked-files=no']) : ''
    if (leftover) throw new Error(`${name} has uncommitted changes in its folder, so nothing was merged. Ask it to commit them:\n${leftover}`)
    return report
  }

  /**
   * Merges the agent's branch into `own`. On a conflict, `keepConflicts` leaves that folder mid-merge for
   * its owner to resolve; otherwise nothing changes there and the agent is sent back to resolve it in its own branch.
   */
  private async runMerge(
    child: Agent,
    own: { branch: string; path: string },
    report: Report,
    keepConflicts: boolean,
  ): Promise<{ text: string; status?: MergeStatus; commit?: string; failed?: boolean }> {
    const { name } = child.info
    const { branch, path } = child.worktree!
    const untracked = existsSync(path) ? (await git(path, ['ls-files', '--others', '--exclude-standard', '--directory'])).split('\n').filter(Boolean) : []
    const notMerged = untracked.length ? ` These untracked files in its folder were not merged: ${untracked.join(', ')}.` : ''
    const message = `${APP_NAME}: merge ${name} (${branch})\n\n${reportText(report)}`
    const outcome = await this.worktrees!.mergeBranch(own.path, branch, message, keepConflicts)
    if ('commit' in outcome) {
      if (outcome.count === 0) return { text: `${own.branch} already has everything on ${branch}: there was nothing to merge.` }
      this.settleTasks(child, 'done')
      const commits = `${outcome.count} commit${outcome.count === 1 ? '' : 's'}`
      return { status: 'merged', commit: outcome.commit, text: `Merged ${name}: ${commits} from ${branch} into ${own.branch}, as ${outcome.commit}.${notMerged}` }
    }
    const conflicts = `Merging ${name} into ${own.branch} conflicts in:\n${outcome.conflicts.join('\n')}\n`
    const failed = (text: string) => ({ status: 'conflict' as const, failed: true, text: conflicts + text })
    if (keepConflicts)
      return failed('Your folder is mid-merge. Resolve the conflicts, git add the files, and run git commit --no-edit to finish with the prepared message. Or run git merge --abort to drop the merge.')
    if (!isRunning(child)) return failed(`Nothing was changed in your folder. ${name} has ended: start a writer to merge ${branch} into its branch and resolve them, or ask the user.`)
    child.lastResult = undefined // so wait_for_agent waits for this round, not the last one
    await child.session.send({ text: `${conflicts}Run git merge ${own.branch} in your folder, resolve the conflicts, commit, and call submit_work again.`, author: 'system' })
    return failed(`Nothing was changed in your folder. ${name} was sent back to merge ${own.branch} into its branch and resolve them. Wait for it with wait_for_agent, then call merge_agent again, or ask the user.`)
  }

  /** Whether merging the agent waits for the user: the project's review setting, or its own or an ancestor's. */
  private reviewed(agent: Agent): boolean {
    for (let at: Agent | undefined = agent; at; at = at.parent) if (at.info.review) return true
    return this.store.projectReview(this.projectOf(agent))
  }

  /** Shows a merge waiting for review on its agent, for the review queue. */
  private showReview(pending: PendingMerge): void {
    const child = this.agents.get(pending.child)
    const report = this.store.reportByID(pending.report)
    if (!child?.worktree || !report) return
    this.reviews.set(pending.id, pending)
    const { goal, approach, assumptions } = report
    child.info.pendingMerge = { id: pending.id, branch: child.worktree.branch, into: pending.targetBranch, by: pending.by, report: { id: report.id, goal, approach, assumptions: assumptions.map((a) => a.text) } }
  }

  private pendingReview(id: string): { pending: PendingMerge; child: Agent; caller: Agent; report: Report } {
    const pending = this.reviews.get(id)
    const child = pending && this.agents.get(pending.child)
    const caller = pending && this.agents.get(pending.by)
    const report = pending && this.store.reportByID(pending.report)
    if (!pending || !child || !caller || !report) throw new Error('That merge is no longer waiting for review')
    return { pending, child, caller, report }
  }

  /** The changes a merge waiting for review brings: its branch since it left the branch it goes into. */
  private reviewDiff(id: string): Promise<string> {
    const { pending, child, caller } = this.pendingReview(id)
    return git(ownBranch(caller)?.path ?? child.worktree!.path, ['diff', `${pending.targetBranch}...${child.worktree!.branch}`])
  }

  /**
   * The user's decision on a merge waiting for review (T28). Approving merges it now; requesting changes
   * sends the sub-agent back with the feedback and the assumptions rejected. The agent that asked is told either way.
   */
  private async review(id: string, seen: string, approve: boolean, feedback: string, rejected: number[]): Promise<string> {
    const { child, caller, report } = this.pendingReview(id)
    const { name } = child.info
    if (report.id !== seen) throw new Error(`${name} handed in a new report after you opened this review. It's shown now: review it again.`)
    const verdicts = report.assumptions.map((_, i) => (rejected.includes(i) ? 'rejected' : 'accepted') as 'accepted' | 'rejected')
    const done = () => {
      this.store.setVerdicts(report.id, verdicts)
      this.reviews.delete(id)
      child.info.pendingMerge = undefined
      this.broadcastAgents()
    }
    if (approve) {
      if (rejected.length) throw new Error('You rejected an assumption: request changes instead of approving.')
      const own = ownBranch(caller)
      if (!own || !this.worktrees) throw new Error(`${caller.info.name} no longer has a branch to merge into.`)
      await this.mergeable(child)
      const outcome = await this.runMerge(child, own, report, false)
      this.store.setMerge(id, { status: outcome.status ?? 'merged', commit: outcome.commit })
      done()
      const text = outcome.text + (outcome.failed ? '' : (await this.removeMerged(child, own)) + (await this.landed(caller, child, own.branch, outcome.commit)))
      this.tell(caller, `review:${id}`, `The user approved merging ${name}. ${text}`)
      return text
    }
    const changes = [feedback.trim(), rejected.length ? `Rejected assumptions:\n${rejected.map((i) => `- ${report.assumptions[i]?.text}`).join('\n')}` : ''].filter(Boolean).join('\n\n')
    if (!changes) throw new Error('Say what to change, or reject an assumption.')
    this.store.setMerge(id, { status: 'rejected', feedback: changes })
    done()
    if (!isRunning(child)) {
      this.tell(caller, `review:${id}`, `The user asked for changes to ${name} instead of merging it:\n\n${changes}\n\n${name} has ended, so it can't make them: start a writer for them, or ask the user.`)
      return `${name} has ended, so it can't make the changes. ${caller.info.name} was told.`
    }
    child.lastResult = undefined
    await child.session.send({ text: `The user reviewed your work and asks for changes before your branch is merged:\n\n${changes}\n\nMake them, commit, and call submit_work again.`, author: 'user' })
    this.tell(caller, `review:${id}`, `The user asked ${name} for changes instead of merging it:\n\n${changes}\n\n${name} was sent back to make them. Wait for it with wait_for_agent, then call merge_agent again.`)
    return `${name} was sent back with your changes.`
  }

  private monitorProvider(agent: Agent) {
    const { info } = agent
    agent.monitor?.close()
    agent.monitor = this.adapters[info.kind]?.monitorProvider?.(info.id, reason => {
      if (this.switching.has(info.id)) return
      const alternatives = this.kinds().filter(kind => kind !== 'fake' && kind !== info.kind)
      info.providerIssue = { id: randomUUID(), reason, since: Date.now(), alternatives }
      // A final ACP failure can arrive after the turn has already ended. Only cancel live retries.
      if (reason === 'overload' && agent.monitor && midTurn(info.status)) {
        void agent.session.interrupt().catch(error => console.warn('Failed to cancel overloaded turn', error))
      }
      this.broadcastAgents()
    })
  }

  private async pump(agent: Agent): Promise<void> {
    const session = agent.session
    for await (const event of session.events) if (session === agent.session) this.emit(agent, event)
  }

  /** Records one of the agent's events, from its session or from agentd itself (ask_user), and passes it on. */
  private emit(agent: Agent, event: AgentEvent): void {
    const before = agent.info.providerIssue
    if (event.type === 'turnStarted') {
      delete agent.info.providerIssue
      this.monitorProvider(agent)
    } else if (before?.reason !== 'overload' && (event.type === 'messageStarted' || event.type === 'toolCallStarted' || (before && event.type === 'textDelta'))) {
      agent.monitor?.progress()
      delete agent.info.providerIssue
    }
    if (event.type === 'turnFinished' || event.type === 'ended') {
      const failed = event.type === 'turnFinished' && event.outcome.type === 'failed' ? event.outcome.message : undefined
      const monitor = agent.monitor
      agent.monitor = undefined
      monitor?.close(failed)
      const cancelledForOverload = event.type === 'turnFinished' && event.outcome.type === 'interrupted' && before?.reason === 'overload'
      if (!failed && !cancelledForOverload) delete agent.info.providerIssue
      for (const command of agent.commands?.values() ?? []) command.controller.abort()
      for (const withdraw of [...agent.asks.values()]) withdraw()
    }
    if (event.type === 'ended') agent.cutOff = cutsOff(event.end, agent.tracker.status)
    // A permission you allowed for the session is answered at once, so it never waits for you.
    const auto = event.type === 'request' && this.autoAllow(agent, event.request)
    if (!auto) agent.tracker.apply(event)
    const entry: Entry = { event, status: agent.tracker.status, at: Date.now() }
    const previousCompletion = agent.info.completedAt
    if (event.type === 'turnStarted') delete agent.info.completedAt
    if (event.type === 'turnFinished' && event.outcome.type === 'completed') agent.info.completedAt = entry.at
    trackSpent(agent, event, entry.at!)
    if (event.type === 'requestResolved' && agent.answers.has(event.id)) {
      entry.answer = agent.answers.get(event.id)
      agent.answers.delete(event.id)
    }
    this.store.append(agent.info.id, entry)
    if (this.worktrees && snapshotted(agent)) {
      if (event.type === 'turnStarted' || event.type === 'toolCallFinished') void this.snapshot(agent)
      if (event.type === 'messageFinished') void (agent.files ?? this.snapshot(agent)).then((at) => at && this.store.addSnapshot(agent.info.id, event.id, at)).catch(() => undefined) // the store closed meanwhile
    }
    this.trackResult(agent, event)
    for (const watcher of agent.watchers) watcher.send({ type: 'entry', agent: agent.info.id, entry })
    const requestsChanged = !auto && trackRequests(agent.info, event)
    const statusChanged = agent.info.status !== entry.status
    if (statusChanged) {
      agent.info.status = entry.status
      this.store.setStatus(agent.info.id, entry.status)
    }
    // A main chat is named from your first message (T58).
    const titled = event.type === 'userMessage' && event.message.author === 'user' && !agent.info.parent && !agent.info.title
    if (titled) agent.info.title = titleOf(event.message.text)
    const read = event.type === 'userMessage' && event.message.author === 'user' && this.unqueue(agent, event.message.text)
    if (before !== agent.info.providerIssue || statusChanged || requestsChanged || titled || read || previousCompletion !== agent.info.completedAt) this.broadcastAgents()
  }

  /** Answers a permission request whose tool you allowed for the session. Says whether it did. */
  private autoAllow(agent: Agent, request: UserRequest): boolean {
    const { kind } = request
    if (kind.type !== 'permission' || kind.everyTime || agent.answers.has(request.id)) return false
    const allowed = this.store.allowedTools(agent.info.id)
    const answer: Answer = { type: 'allow', forSession: true }
    if (agent.commands?.has(request.id)) {
      // The wildcard predates shell approval. Require an explicit grant, always offline.
      if (!allowed.includes('run_command')) return false
      // Record the request before its resolution. Only agentd owns this approval.
      queueMicrotask(() => agent.asks.get(request.id)?.(answer))
      return true
    }
    // A CLI-native tool with the same name does not use our sandbox.
    if (kind.tool === 'run_command' || (!allowed.includes('*') && !allowed.includes(kind.tool))) return false
    agent.answers.set(request.id, answer)
    agent.session.respond(request.id, answer).catch(() => agent.answers.delete(request.id))
    return true
  }

  /** Takes your message off the agent's queued ones, once it reads it. */
  private unqueue(agent: Agent, text: string): boolean {
    const queued = agent.info.queued
    const at = queued?.indexOf(text) ?? -1
    if (!queued || at < 0) return false
    queued.splice(at, 1)
    if (!queued.length) delete agent.info.queued
    return true
  }

  /**
   * Collects each turn's text and hands the result to `wait_for_agent`, or else to the parent as a
   * message. Replaying the store (`live` false) only rebuilds the last result.
   */
  private trackResult(agent: Agent, event: AgentEvent, live = true): void {
    switch (event.type) {
      case 'userMessage':
        if (event.message.midTurn) {
          if (!live) return
          if (event.message.author === 'user') (agent.steered ??= []).push(event.message.text)
          for (const wake of agent.wakes) wake(event.message.author === 'user' ? 'The user wrote to you' : 'A message came for you')
          return
        }
        agent.lastSteered = undefined
        return void (agent.fromUser = event.message.author === 'user' ? event.message.text : undefined)
      case 'turnStarted':
        // With no message of its own, the turn is the one the CLI started for what you wrote too late in the last.
        if (agent.lastSteered) agent.fromUser = agent.lastSteered
        agent.lastSteered = undefined
        agent.failures = undefined
        agent.reportCall = undefined
        agent.reported = false
        return agent.turnText.clear()
      case 'toolCallStarted':
        if (isAppTool(event.call.name, 'submit_work')) agent.reportCall = event.call.id
        return
      case 'toolCallFinished':
        if (event.id === agent.reportCall && !event.result.isError) agent.reported = true
        return
      case 'textDelta':
        return void agent.turnText.set(event.id, (agent.turnText.get(event.id) ?? '') + event.text)
      case 'turnFinished': {
        const { outcome } = event
        const text = [...agent.turnText.values()].filter((t) => t.trim()).at(-1) ?? '(no reply)'
        const ending = outcome.type === 'completed' ? text : outcome.type === 'interrupted' ? `Interrupted. Last reply: ${text}` : `Failed: ${outcome.message}`
        const report = agent.reported ? this.store.report(agent.info.id) : undefined
        // The report replaces the last message, which mostly repeats it; an unfinished turn still says how it ended.
        const result = !report ? ending : outcome.type === 'completed' ? reportText(report) : `${reportText(report)}\n\n${ending}`
        if (live && this.switching.has(agent.info.id)) return
        if (!live) return void (agent.lastResult = result)
        this.deliver(agent, result)
        if (agent.unread.size === 0) return
        const results = [...agent.unread.values()].join('\n\n')
        agent.unread.clear()
        this.saveUnread(agent)
        return void agent.session.send({ text: results, author: 'system' }).catch(() => undefined) // it ended meanwhile
      }
      case 'ended':
        if (!live || this.switching.has(agent.info.id)) return
        if (event.end.type === 'crashed') {
          this.settleTasks(agent, 'failed')
          this.failHolds(agent, `${agent.info.name} crashed`)
        }
        // A crash always reaches the parent (DESIGN §8); a stop only answers waiters, so stopping everything wakes no one.
        if (agent.waiters.size > 0 || event.end.type === 'crashed') this.deliver(agent, event.end.type === 'stopped' ? `${agent.info.name} was stopped.` : `${agent.info.name} crashed: ${event.end.message}`)
        return
    }
  }

  private deliver(agent: Agent, result: string): void {
    // A fork is yours: the original's parent didn't start it, so hears from it only when it sent it a message.
    const to = agent.replyTo ?? (agent.info.forkedFrom ? undefined : agent.parent)
    agent.replyTo = undefined
    const { fromUser, steered, info } = agent
    agent.fromUser = agent.steered = undefined
    if (steered) agent.lastSteered = steered.join('\n\n')
    if (fromUser && to === agent.parent)
      result = `The user messaged ${info.name} directly, so this turn wasn't one you asked for. They wrote:\n${quote([fromUser, ...(steered ?? [])].join('\n\n'))}\n\n${info.name}'s reply:\n${result}`
    else if (steered && to === agent.parent) result = `While ${info.name} worked, the user also wrote to it:\n${quote(steered.join('\n\n'))}\n\n${info.name}'s reply:\n${result}`
    agent.lastResult = result
    if (agent.waiters.size > 0) {
      for (const waiter of agent.waiters) waiter(result)
      return agent.waiters.clear()
    }
    // Mid-turn the recipient may still call wait_for_agent for it, which picks it up by the sub-agent's id.
    if (to) this.tell(to, agent.info.id, `Sub-agent "${agent.info.name}" (agent_id ${agent.info.id}) finished:\n\n${result}`)
  }

  /**
   * A message from the app to a running agent: now if it's idle. Mid-turn, a CLI that steers reads it at its next step (T64);
   * otherwise, or while its sub-agents are brought back, it's held under `key` until its turn ends.
   */
  private tell(agent: Agent, key: string, text: string): void {
    const switching = this.switching.has(agent.info.id)
    if (!isRunning(agent) && !switching) return
    const busy = agent.info.status !== 'idle'
    if (switching || agent.restoring || (busy && !steers(agent))) return void (agent.unread.set(key, text), this.saveUnread(agent))
    agent.session.send({ text, author: 'system', ...(busy && { steer: newsNote(text) }) }).catch(() => undefined) // it ended meanwhile
  }

  private doctorHost(): AgentdDoctor {
    if (!this.doctor) throw new AgentError('notSupported', "this agentd doesn't run setup checks")
    return this.doctor
  }

  /**
   * Runs a fix's command (an install or a sign-in) in a tmux window of its own, which the window shows with `openTerminal`.
   * Running the same fix again replaces its window. Resolves with the terminal's id.
   */
  private async runFix(check: string, action: string): Promise<{ terminal: string }> {
    const doctor = this.doctorHost()
    const command = await doctor.command(check, action)
    if (!this.tmux) throw new AgentError('notSupported', `HussHuss needs tmux to run this here. Run it in Terminal instead: ${command}`)
    const id = setupTerminalID(check, action)
    const old = await this.windowOf(id)
    if (old) await this.tmux.killWindow(old).catch(() => undefined)
    const report = this.toolsHost().report()
    const env = doctor.environment(report)
    await this.tmux.createWindow({ agentID: id, name: `setup ${check}`, command: setupCommand(doctor.shell(), command), directory: env.HOME ?? '/', environment: env })
    return { terminal: id }
  }

  private toolsHost(): ToolsHost {
    if (!this.tools) throw new AgentError('notSupported', "this agentd doesn't look for tools")
    return this.tools
  }

  /** The kinds it can run: an adapter is missing when its CLI isn't installed. */
  private kinds(): AgentKind[] {
    return (Object.keys(this.adapters) as AgentKind[]).filter((kind) => this.adapters[kind])
  }

  private list(): AgentInfo[] {
    return [...this.agents.values()].map((agent) => {
      const { info, parent } = agent
      let root = agent
      while (root.parent) root = root.parent
      const tasks = parent ? [] : this.store.tasks(info.id).map((task) => this.withSpent(task))
      return { ...info, ...(root.project && { project: root.project }), ...(tasks.length && { tasks }) }
    })
  }

  /**
   * What a task's work spent (T61): its assignee's calls and its sub-agents', or, when the main agent does it
   * itself, the main agent's calls while it ran.
   */
  private withSpent(task: TaskInfo): TaskInfo {
    const assignee = task.assignee ? this.agents.get(task.assignee) : undefined
    if (!assignee || task.startedAt === undefined) return task
    const end = task.finishedAt ?? Infinity
    const calls = assignee.parent
      ? [...this.agents.values()].filter((a) => a === assignee || isUnder(a, assignee)).flatMap((a) => a.calls)
      : assignee.calls.filter(({ at }) => at >= task.startedAt! && at <= end)
    return calls.length ? { ...task, spent: addSpent(...calls.map(({ spent }) => spent)) } : task
  }

  /** The agent's open tasks follow its work (T34): done when its branch merges, failed when it crashes or is discarded. */
  private settleTasks(agent: Agent, status: TaskStatus): void {
    const open = this.store.tasks(agent.info.id).filter((t) => t.assignee === agent.info.id && (t.status === 'todo' || t.status === 'inProgress'))
    for (const task of open) this.store.updateTask(agent.info.id, task.id, { status })
    if (open.length) this.broadcastAgents()
  }

  private broadcastAgents(): void {
    const agents = this.list()
    for (const connection of this.connections) connection.send({ type: 'agents', agents })
  }
}

/** Whether something already serves `path`. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}
