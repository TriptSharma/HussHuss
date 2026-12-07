import { expect, test } from 'vitest'
import type { Answer, RequestKind } from '../core/agent/interface'
import type { AgentInfo, PendingReview } from '../core/ui-protocol'
import type { OpenTarget } from '../preload/api'
import { type Alert, notifier } from './notifier'

test('notifies new requests and merges, answers from buttons and replies, and closes what was answered elsewhere (T39)', async () => {
  const shown = new Map<string, { alert: Alert; on: { action(i: number): void; reply(text: string): void; click(): void }; closed: boolean }>()
  const calls: string[] = []
  const opened: OpenTarget[] = []
  let watching = false
  let refuse = false
  const notify = notifier({
    show(alert, on) {
      const entry = { alert, on, closed: false }
      shown.set(alert.body, entry)
      return { close: () => void (entry.closed = true) }
    },
    respond: async (agent: string, request: string, answer: Answer) => {
      calls.push(`${agent}/${request} ${JSON.stringify(answer)}`)
      if (refuse) throw new Error('already answered')
    },
    approve: async (merge: string, report: string) => void calls.push(`approve ${merge} ${report}`),
    open: (target: OpenTarget) => void opened.push(target),
    watching: () => watching,
  })
  const agent = (id: string, parent?: string, more: Partial<AgentInfo> = {}) => ({ id, name: id, parent, status: 'idle', ...more }) as AgentInfo
  const asking = (id: string, kinds: Record<string, RequestKind>) =>
    agent(id, 'lead', { status: 'waitingInput', requests: Object.entries(kinds).map(([rid, kind]) => ({ request: { id: rid, kind }, since: 1 })) })
  const question = (text: string, options: string[], multiSelect = false): RequestKind => ({ type: 'question', questions: [{ text, options: options.map((label) => ({ label })), multiSelect }] })
  const merge = (report: string): PendingReview => ({ id: 'm1', branch: 'husshuss/w', into: 'main', by: 'lead', report: { id: report, goal: `Goal ${report}`, approach: '', assumptions: [] } })

  // The list when the app opens: already open, so not notified.
  notify([agent('lead'), asking('old', { r0: question('Old?', ['Yes']) })])
  expect(shown.size).toBe(0)

  const permission: RequestKind = { type: 'permission', tool: 'Bash', summary: 'date > when.txt', inputJSON: '{}' }
  const requests = {
    perm: permission,
    pick: question('Tea or coffee?', ['Tea', 'Coffee']),
    free: question('Name the branch?', []),
    many: question('Which one?', ['1', '2', '3', '4', '5']),
    multi: question('Which ones?', ['a', 'b'], true),
    plan: { type: 'plan', plan: 'The plan' } as RequestKind,
    tool: { ...permission, tool: 'mcp__docs__search', summary: 'search docs' } as RequestKind,
  }
  notify([agent('lead'), asking('old', { r0: question('Old?', ['Yes']) }), asking('a1', requests), agent('w', 'lead', { pendingMerge: merge('rep1') })])
  expect([...shown.values()].map(({ alert }) => [alert.title, alert.subtitle, alert.body, alert.actions.join('|'), alert.reply ?? '-'])).toEqual([
    ['a1 asks to run a command', 'in lead', 'date > when.txt', 'Allow|Deny', '-'],
    ['a1 asks you', 'in lead', 'Tea or coffee?', 'Tea|Coffee', '-'],
    ['a1 asks you', 'in lead', 'Name the branch?', '', 'Your answer'],
    // Too many options, several choices, or a plan: answered in the app.
    ['a1 asks you', 'in lead', 'Which one?', '', '-'],
    ['a1 asks you', 'in lead', 'Which ones?', '', '-'],
    ['a1 has a plan for you to approve', 'in lead', 'The plan', '', '-'],
    ['a1 asks to use mcp__docs__search', 'in lead', 'search docs', 'Allow|Deny', '-'],
    ["w's work is waiting for your review", 'in lead', 'Goal rep1', 'Approve', '-'],
  ])

  shown.get('date > when.txt')!.on.action(1)
  shown.get('Tea or coffee?')!.on.action(0)
  shown.get('Name the branch?')!.on.reply('feature/x')
  shown.get('Goal rep1')!.on.action(0)
  shown.get('Which one?')!.on.click()
  await Promise.resolve()
  expect(calls).toEqual(['a1/perm {"type":"deny"}', 'a1/pick {"type":"answers","answers":["Tea"]}', 'a1/free {"type":"answers","answers":["feature/x"]}', 'approve m1 rep1'])
  expect(opened).toEqual([{ agent: 'a1' }])

  // An answer that fails opens the app at the request.
  refuse = true
  shown.get('Which ones?')!.on.click()
  shown.get('date > when.txt')!.on.action(0)
  await new Promise((resolve) => setTimeout(resolve))
  expect(opened).toEqual([{ agent: 'a1' }, { agent: 'a1' }, { agent: 'a1' }])

  // Answered in the app: its notification closes. A new report replaces the merge's notification.
  const { perm: _, ...left } = requests
  notify([agent('lead'), asking('a1', left), agent('w', 'lead', { pendingMerge: merge('rep2') })])
  expect(shown.get('date > when.txt')!.closed).toBe(true)
  expect(shown.get('Goal rep1')!.closed).toBe(true)
  expect(shown.get('Goal rep2')!.alert.actions).toEqual(['Approve'])
  expect(shown.get('Tea or coffee?')!.closed).toBe(false)

  // While you're looking at the app, nothing new is notified, then or later.
  watching = true
  notify([agent('lead'), asking('a1', { ...left, later: question('Later?', ['Ok']) })])
  watching = false
  notify([agent('lead'), asking('a1', { ...left, later: question('Later?', ['Ok']) })])
  expect(shown.has('Later?')).toBe(false)
  expect(shown.get('Goal rep2')!.closed).toBe(true)
})
