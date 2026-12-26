// The chat transcript: agent events folded into display items. Pure, so React can replay it.
import type { AgentEvent, AgentStatus, Answer, OutgoingMessage, RequestKind, TokenUsage, ToolCall, ToolResult, UserRequest } from '../core/agent/interface'
import { isAppTool } from '../core/control-protocol'
import { trackTiming, type Timing } from './performance'
import { addSpent } from '../core/ui-protocol'
import type { Entry, Spent, Update } from '../preload/api'

/** `open`: the text is still streaming, the tool still running, the request still unanswered. A closed request's `answer` is the one given here. */
export type Item =
  | { kind: 'user'; key: string; message: OutgoingMessage }
  /** `endsTurn`: the last thing a completed turn said, where an agent that forks only at turn ends can fork. */
  | { kind: 'text'; key: string; text: string; open: boolean; endsTurn?: boolean }
  | { kind: 'tool'; key: string; call: ToolCall; result?: ToolResult; open: boolean; startedAt?: number }
  | { kind: 'request'; key: string; request: UserRequest; open: boolean; output?: string; answer?: Answer }
  | { kind: 'notice'; key: string; text: string; error: boolean }
  /** What a finished turn spent (T61); `wall` is the turn's own time, tool runs and waits included. */
  | { kind: 'stats'; key: string; spent: Spent; wall?: number; calls?: ModelCall[] }

/** One model call of a turn (T61): its tokens and time, and what the model did in it. */
export interface ModelCall {
  usage: TokenUsage
  ms: number
  model?: string
  /** The tools it called and the text it wrote, in a few words each. */
  did: string[]
}

export interface Transcript {
  timing?: Timing
  items: Item[]
  status: AgentStatus
  /** The running turn's model calls so far, each one's details, what the current call has done, and when the turn started. */
  turn?: Spent & { startedAt?: number; log?: ModelCall[]; did?: string[]; wrote?: number }
}

export const emptyTranscript: Transcript = { items: [], status: 'idle' }

/** `error` and `notice` are local: a call the main process rejected, or what a merge did. */
export function reduce(state: Transcript, update: Update | { error: string } | { notice: string }): Transcript {
  if ('backlog' in update) return update.backlog.reduce((t, entry) => reduce(t, { entry }), emptyTranscript)
  if ('commandOutput' in update) {
    const { id, output } = update.commandOutput
    return { ...state, items: state.items.map(item => item.kind === 'request' && item.key === id ? { ...item, output } : item) }
  }
  if ('error' in update) return { ...state, items: [...state.items, notice(state.items, update.error, true)] }
  if ('notice' in update) return { ...state, items: [...state.items, notice(state.items, update.notice, false)] }
  return { ...appendEntry(state, update.entry), timing: trackTiming(state.timing, update.entry) }
}

function appendEntry(state: Transcript, { event, at, answer, status }: Entry): Transcript {
  const items = apply(state.items, event, answer, at)
  const { turn } = state
  if (event.type === 'turnStarted') return { items, status, turn: { ...addSpent(), startedAt: at } }
  if (event.type === 'toolCallStarted') return { items, status, turn: turn && { ...turn, did: [...(turn.did ?? []), clip(`${event.call.name.replace(/^mcp__husshuss__/, '')} ${event.call.summary}`.trim())] } }
  if (event.type === 'textDelta') return { items, status, turn: turn && { ...turn, wrote: (turn.wrote ?? 0) + event.text.length } }
  if (event.type === 'usage') {
    const did = [...(turn?.wrote ? [`wrote ${turn.wrote} characters`] : []), ...(turn?.did ?? [])]
    const call: ModelCall = { usage: event.usage, ms: event.ms, ...(event.model ? { model: event.model } : {}), did }
    return { items, status, turn: { ...turn, ...addSpent(turn, { ...event.usage, calls: 1, ms: event.ms }), log: [...(turn?.log ?? []), call], did: [], wrote: 0 } }
  }
  if (event.type !== 'turnFinished') return { items, status, turn }
  // Without per-call usage (Codex untested, chats from before T61), the turn's own total.
  const spent = turn?.calls ? addSpent(turn) : event.usage && { ...event.usage, calls: 0, ms: 0 }
  const wall = at !== undefined && turn?.startedAt !== undefined ? at - turn.startedAt : undefined
  const stats: Item | undefined = spent && { kind: 'stats', key: `s${items.length}`, spent, ...(wall !== undefined ? { wall } : {}), ...(turn?.log?.length ? { calls: turn.log } : {}) }
  return { items: stats ? [...items, stats] : items, status }
}

const clip = (text: string, max = 100) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** A token count as 830, 12.4k or 1.2M. */
export function tokens(n: number): string {
  return n < 1000 ? String(n) : n < 1e6 ? `${(n / 1e3).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`
}

/** A duration as 12s or 1m 05s. */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

/** What a task's work spent, with its time from start to end (or to now while it runs). */
export function taskSpent(task: { spent?: Spent; startedAt?: number; finishedAt?: number }, now = Date.now()): { line: string; detail: string } | undefined {
  if (!task.spent) return undefined
  return spentLine(task.spent, task.startedAt === undefined ? undefined : (task.finishedAt ?? now) - task.startedAt)
}

/** One line on what was spent, and its detail for a tooltip. */
export function spentLine(spent: Spent, wall?: number): { line: string; detail: string } {
  const parts = [`${tokens(spent.input)} tokens in`, `${tokens(spent.output)} out`]
  if (spent.calls) parts.push(`${spent.calls} call${spent.calls === 1 ? '' : 's'}`)
  if (wall !== undefined || spent.ms) parts.push(duration(wall ?? spent.ms))
  const detail = `Input ${spent.input.toLocaleString()} tokens, ${spent.cachedInput.toLocaleString()} of them cached · output ${spent.output.toLocaleString()}` + (spent.ms ? ` · model time ${duration(spent.ms)}` : '')
  return { line: parts.join(' · '), detail }
}

function apply(items: Item[], event: AgentEvent, answer?: Answer, at?: number): Item[] {
  switch (event.type) {
    case 'userMessage':
      return [...items, { kind: 'user', key: `u${items.length}`, message: event.message }]
    case 'messageStarted':
      return [...items, { kind: 'text', key: event.id, text: '', open: true }]
    case 'textDelta':
      if (!items.some((item) => item.key === event.id)) items = apply(items, { type: 'messageStarted', id: event.id })
      return update(items, event.id, (item) => (item.kind === 'text' ? { ...item, text: item.text + event.text } : item))
    case 'messageFinished':
      return update(items, event.id, (item) => ({ ...item, open: false }))
    case 'toolCallStarted':
      return [...items, { kind: 'tool', key: event.call.id, call: event.call, open: true, startedAt: at }]
    case 'toolCallFinished':
      return update(items, event.id, (item) => (item.kind === 'tool' ? { ...item, result: event.result, open: false } : item))
    case 'usage':
      return items
    case 'request':
      return [...items, { kind: 'request', key: event.request.id, request: event.request, open: true }]
    case 'requestResolved':
      return update(items, event.id, (item) => (item.kind === 'request' ? { ...item, open: false, answer } : item))
    case 'turnFinished': {
      const { outcome } = event
      const closed = closeAll(items)
      const last = closed.at(-1)
      if (outcome.type === 'completed' && last?.kind === 'text') closed[closed.length - 1] = { ...last, endsTurn: true }
      if (outcome.type === 'interrupted') return [...closed, notice(closed, 'Interrupted', false)]
      if (outcome.type === 'failed') return [...closed, notice(closed, `Turn failed: ${outcome.message}`, true)]
      return closed
    }
    case 'ended': {
      const { end } = event
      const closed = closeAll(items)
      const text = end.type === 'stopped' ? 'Session ended' : `Agent crashed: ${end.message}`
      return [...closed, notice(closed, text, end.type === 'crashed')]
    }
    case 'turnStarted':
      return items
  }
}

const notice = (items: Item[], text: string, error: boolean): Item => ({ kind: 'notice', key: `n${items.length}`, text, error })

const update = (items: Item[], key: string, change: (item: Item) => Item): Item[] =>
  items.map((item) => (item.key === key ? change(item) : item))

/** A turn that ends mid-stream (interrupt, crash) leaves nothing looking busy. */
const closeAll = (items: Item[]): Item[] => items.map((item) => ('open' in item && item.open ? { ...item, open: false } : item))

export function requestTitle(kind: RequestKind): string {
  switch (kind.type) {
    case 'permission':
      return `Permission for ${kind.tool} ${kind.summary}`
    case 'question':
      return kind.questions.map((q) => q.text).join(' · ')
    case 'plan':
      return 'Plan approval'
  }
}

/** How a closed request ended. Without an answer it was answered in the terminal or withdrawn. */
export function answerSummary(kind: RequestKind, answer: Answer | undefined): string {
  if (!answer) return 'Closed'
  switch (answer.type) {
    case 'allow':
      if (kind.type === 'permission' && kind.managedCommand && answer.network) return 'Allowed once with network'
      return answer.forSession ? 'Allowed for this session' : 'Allowed'
    case 'deny':
      return answer.reason ? `Denied: ${answer.reason}` : 'Denied'
    case 'answers':
      return kind.type === 'question' && kind.questions.length > 1
        ? kind.questions.map((q, i) => `${q.text} ${answer.answers[i] ?? ''}`).join(' · ')
        : answer.answers.join(' · ')
    case 'approvePlan':
      return 'Approved'
    case 'requestChanges':
      return `Changes requested: ${answer.feedback}`
  }
}

/** A tool call or request record: one step of a run. Completion reports and merges stand on their own. */
const isStep = (item: Item) => item.kind === 'request' || (item.kind === 'tool' && !isAppTool(item.call.name, 'submit_work') && !isAppTool(item.call.name, 'merge_agent'))

/** The chat's items with each run of steps in a group, which the chat shows as one card (T58). */
export function groupSteps(items: Item[]): (Item | Item[])[] {
  const out: (Item | Item[])[] = []
  for (const item of items) {
    const last = out.at(-1)
    if (!isStep(item)) out.push(item)
    else if (Array.isArray(last)) last.push(item)
    else out.push([item])
  }
  return out
}
