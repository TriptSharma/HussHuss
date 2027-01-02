import type { Answer, UserRequest } from '../core/agent/interface'
import type { AgentInfo } from '../core/ui-protocol'
import type { OpenTarget } from '../preload/api'

// macOS notifications for open requests and merges waiting for review (T39). Simple ones are answered from the
// notification's buttons or reply box; clicking one opens the app where it can be answered.

/** A notification to show. */
export interface Alert {
  title: string
  subtitle?: string
  body: string
  /** Button labels. */
  actions: string[]
  /** A reply box with this placeholder. */
  reply?: string
}

export interface NotifierHooks {
  show(alert: Alert, on: { action(index: number): void; reply(text: string): void; click(): void }): { close(): void }
  respond(agent: string, request: string, answer: Answer): Promise<unknown>
  approve(merge: string, report: string): Promise<unknown>
  open(target: OpenTarget): void
  /** You're looking at the app: its Needs you and Review counts already show what's new. */
  watching(): boolean
}

/** What a permission is for, by the tool names Claude Code and Codex use. */
const ASKS_TO: Record<string, string> = { Bash: 'run a command', commandExecution: 'run a command', Edit: 'change files', Write: 'change files', MultiEdit: 'change files', NotebookEdit: 'change files', fileChange: 'change files', github: 'use GitHub' }

/** At most this many options become buttons; a longer question is answered in the app. */
const BUTTONS = 4

interface Pending {
  alert: Alert
  target: OpenTarget
  /** The button answers, in order. */
  answer(index: number): Promise<unknown>
  /** The reply box's answer. */
  reply?(text: string): Promise<unknown>
}

function requestAlert(agent: AgentInfo, request: UserRequest, hooks: NotifierHooks): Pending {
  const target = { agent: agent.id }
  const respond = (answer: Answer) => hooks.respond(agent.id, request.id, answer)
  const kind = request.kind
  if (kind.type === 'permission') {
    const answers: Answer[] = [{ type: 'allow' }, { type: 'deny' }]
    return { target, alert: { title: `${agent.name} asks to ${ASKS_TO[kind.tool] ?? `use ${kind.tool}`}`, body: kind.summary, actions: ['Allow', 'Deny'] }, answer: (i) => respond(answers[i]!) }
  }
  if (kind.type === 'plan') return { target, alert: { title: `${agent.name} has a plan for you to approve`, body: kind.plan.slice(0, 300), actions: [] }, answer: async () => undefined }
  const [first, ...rest] = kind.questions
  const body = (first?.text ?? '') + (rest.length ? ` (and ${rest.length} more)` : '')
  const alert: Alert = { title: `${agent.name} asks you`, body, actions: [] }
  const answer = async () => undefined
  if (!first || rest.length || first.multiSelect) return { target, alert, answer }
  if (!first.options.length) return { target, alert: { ...alert, reply: 'Your answer' }, answer, reply: (text) => respond({ type: 'answers', answers: [text] }) }
  if (first.options.length > BUTTONS) return { target, alert, answer }
  const labels = first.options.map((option) => option.label)
  return { target, alert: { ...alert, actions: labels }, answer: (i) => respond({ type: 'answers', answers: [labels[i]!] }) }
}

/** Everything open now, by a key that changes when it needs a new notification. */
function pending(agents: AgentInfo[], hooks: NotifierHooks): Map<string, () => Pending> {
  const byID = new Map(agents.map((agent) => [agent.id, agent]))
  const sessionOf = (agent: AgentInfo) => {
    let root = agent
    for (let up = byID.get(root.parent ?? ''); up; up = byID.get(up.parent ?? '')) root = up
    return root === agent ? undefined : `in ${root.name}`
  }
  const open = new Map<string, () => Pending>()
  for (const agent of agents) {
    const subtitle = sessionOf(agent)
    for (const { request } of agent.requests ?? []) {
      open.set(`${agent.id}/${request.id}`, () => {
        const made = requestAlert(agent, request, hooks)
        return { ...made, alert: { ...made.alert, subtitle } }
      })
    }
    const merge = agent.pendingMerge
    // A new report replaces the one waiting, so it gets a new notification and the old one's Approve can't approve it.
    if (merge)
      open.set(`merge/${merge.id}/${merge.report.id}`, () => ({
        target: { review: true },
        alert: { title: `${agent.name}'s work is waiting for your review`, subtitle, body: merge.report.goal, actions: ['Approve'] },
        answer: () => hooks.approve(merge.id, merge.report.id),
      }))
  }
  return open
}

/** Returns the function to call with each agent list. The first list only records what's already open: you're opening the app. */
export function notifier(hooks: NotifierHooks): (agents: AgentInfo[]) => void {
  const seen = new Map<string, { close(): void } | undefined>()
  let first = true
  return (agents) => {
    const open = pending(agents, hooks)
    for (const [key, shown] of seen) {
      if (open.has(key)) continue
      shown?.close() // answered elsewhere
      seen.delete(key)
    }
    const quiet = first || hooks.watching()
    first = false
    for (const [key, make] of open) {
      if (seen.has(key)) continue
      if (quiet) {
        seen.set(key, undefined)
        continue
      }
      const { alert, target, answer, reply } = make()
      // A failed answer (it was answered elsewhere, or agentd refused it) opens the app, where it shows.
      const settle = (answered: Promise<unknown>) => void answered.catch(() => hooks.open(target))
      seen.set(key, hooks.show(alert, { action: (i) => settle(answer(i)), reply: (text) => reply && settle(reply(text)), click: () => hooks.open(target) }))
    }
  }
}
