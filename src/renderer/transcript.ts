// The chat transcript: agent events folded into display items. Pure, so React can replay it.
import type { AgentEvent, AgentStatus, Answer, OutgoingMessage, RequestKind, ToolCall, ToolResult, UserRequest } from '../core/agent/interface'
import { isAppTool } from '../core/control-protocol'
import type { Update } from '../preload/api'

/** `open`: the text is still streaming, the tool still running, the request still unanswered. A closed request's `answer` is the one given here. */
export type Item =
  | { kind: 'user'; key: string; message: OutgoingMessage }
  /** `endsTurn`: the last thing a completed turn said, where an agent that forks only at turn ends can fork. */
  | { kind: 'text'; key: string; text: string; open: boolean; endsTurn?: boolean }
  | { kind: 'tool'; key: string; call: ToolCall; result?: ToolResult; open: boolean }
  | { kind: 'request'; key: string; request: UserRequest; open: boolean; answer?: Answer }
  | { kind: 'notice'; key: string; text: string; error: boolean }

export interface Transcript {
  items: Item[]
  status: AgentStatus
}

export const emptyTranscript: Transcript = { items: [], status: 'idle' }

/** `error` and `notice` are local: a call the main process rejected, or what a merge did. */
export function reduce(state: Transcript, update: Update | { error: string } | { notice: string }): Transcript {
  if ('backlog' in update) return update.backlog.reduce((t, entry) => reduce(t, { entry }), emptyTranscript)
  if ('error' in update) return { ...state, items: [...state.items, notice(state.items, update.error, true)] }
  if ('notice' in update) return { ...state, items: [...state.items, notice(state.items, update.notice, false)] }
  return { items: apply(state.items, update.entry.event, update.entry.answer), status: update.entry.status }
}

function apply(items: Item[], event: AgentEvent, answer?: Answer): Item[] {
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
      return [...items, { kind: 'tool', key: event.call.id, call: event.call, open: true }]
    case 'toolCallFinished':
      return update(items, event.id, (item) => (item.kind === 'tool' ? { ...item, result: event.result, open: false } : item))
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
