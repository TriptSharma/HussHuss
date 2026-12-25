import { describe, expect, it } from 'vitest'
import type { AgentInfo } from '../preload/api'
import { badge, board, byProject, chatTitle, crew, projectName, statusWord, taskSteps, taskWord } from './columns'
import { toolPhrase } from './tool-phrase'

const agent = (id: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({ id, name: id, kind: 'claude-code', workingDirectory: '/w', status: 'idle', capabilities: [], ...extra })
const ask = { request: { id: 'r', kind: { type: 'question' as const, questions: [] } } }

describe('board', () => {
  it('puts each agent in one column, finished sub-agents in none', () => {
    const agents = [
      agent('lead', { status: 'running' }),
      agent('asks', { parent: 'lead', status: 'waitingInput', requests: [{ ...ask, since: 2 }] }),
      agent('mul', { parent: 'lead', pendingMerge: { id: 'm', branch: 'b', into: 'i', by: 'lead', report: { id: 'r', goal: 'g', approach: 'a', assumptions: [] } } }),
      agent('sub', { parent: 'lead', status: 'running' }),
      agent('done', { parent: 'lead', status: 'done' }),
      agent('old', { status: 'done' }),
      agent('fork', { forkedFrom: 'old' }),
    ]
    const columns = board(agents)
    expect(columns.needsYou.map((a) => a.id)).toEqual(['asks'])
    expect(columns.review.map((a) => a.id)).toEqual(['mul'])
    expect(columns.working.map((a) => a.id)).toEqual(['sub', 'lead'])
    expect(columns.finished.map((a) => a.id)).toEqual(['fork', 'old'])
  })

  it('lists requests oldest first', () => {
    const agents = [agent('a', { requests: [{ ...ask, since: 5 }] }), agent('b', { requests: [{ ...ask, since: 1 }] })]
    expect(board(agents).needsYou.map((a) => a.id)).toEqual(['b', 'a'])
  })

  it('names chats and projects, and says status in words', () => {
    expect(chatTitle(agent('lead', { title: 'Add mul' }))).toBe('Add mul')
    expect(chatTitle(agent('lead'))).toBe('lead')
    expect(projectName(agent('a', { project: '/Users/me/calc-demo' }))).toBe('calc-demo')
    expect(projectName(agent('a'))).toBe('Other')
    expect(statusWord(agent('a'), true)).toBe('Your turn')
    expect(statusWord(agent('a'), false)).toBe('Idle')
    expect(statusWord(agent('a', { status: 'running', requests: [{ ...ask, since: 0 }] }), true)).toBe('Needs you')
  })

  it('counts a session’s sub-agents, and groups chats by project', () => {
    const lead = agent('lead')
    const agents = [lead, agent('a', { parent: 'lead', status: 'running' }), agent('b', { parent: 'a' }), agent('other')]
    expect(crew(lead, agents)).toEqual({ total: 2, working: 1 })
    const rows = [{ agent: agent('x', { project: '/p/one' }) }, { agent: agent('y', { project: '/p/two' }) }, { agent: agent('z', { project: '/p/one' }) }]
    expect(byProject(rows).map((g) => [g.project, g.rows.map((r) => r.agent.id)])).toEqual([
      ['one', ['x', 'z']],
      ['two', ['y']],
    ])
  })
})

describe('toolPhrase', () => {
  const call = (name: string, input: object, summary = '') => ({ id: '1', name, summary, inputJSON: JSON.stringify(input) })

  it('says what built-in tools did', () => {
    expect(toolPhrase(call('Bash', { command: 'npm test\nmore' }))).toEqual({ text: 'Ran', detail: 'npm test' })
    expect(toolPhrase(call('Edit', {}, 'src/a.ts'))).toEqual({ text: 'Edited', detail: 'src/a.ts' })
    expect(toolPhrase(call('commandExecution', {}, 'ls'))).toEqual({ text: 'Ran', detail: 'ls' })
  })

  it('names the agents HussHuss tools act on, from both CLIs', () => {
    const names = (id: string) => (id === 'x1' ? 'mul' : undefined)
    expect(toolPhrase(call('mcp__husshuss__spawn_agent', { name: 'mul', task: 'Write mul' }))).toEqual({ text: 'Started writer mul', detail: 'Write mul' })
    expect(toolPhrase(call('mcp__husshuss__spawn_agent', { name: 'r', task: 'Look', writes: false }))).toEqual({ text: 'Started reader r', detail: 'Look' })
    expect(toolPhrase(call('husshuss.send_to_agent', { agent_id: 'x1', message: 'hi' }), names)).toEqual({ text: 'Messaged mul', detail: 'hi' })
    expect(toolPhrase(call('husshuss.wait_for_agent', { agent_id: 'zz' }), names)).toEqual({ text: 'Waited for a sub-agent' })
  })

  it('falls back to the name and summary', () => {
    expect(toolPhrase(call('mcp__github__create_issue', {}))).toEqual({ text: 'Used create issue from github' })
    expect(toolPhrase({ id: '1', name: 'Odd', summary: 'x', inputJSON: 'not json' })).toEqual({ text: 'Odd', detail: 'x' })
  })
})

describe('chips', () => {
  const merge = { id: 'm', branch: 'b', into: 'i', by: 'lead', report: { id: 'r', goal: 'g', approach: 'a', assumptions: [] } }
  it('puts a request before a merge, and a merge before the status', () => {
    expect(badge(agent('a', { pendingMerge: merge, requests: [{ ...ask, since: 1 }] })).word).toBe('Needs you')
    expect(badge(agent('a', { pendingMerge: merge, status: 'done' }))).toEqual({ word: 'Ready to merge', tone: 'review' })
    expect(badge(agent('a'), true)).toEqual({ word: 'Your turn', tone: 'idle' })
  })
  it('calls a task waiting on an unfinished one Waiting', () => {
    const tasks = [
      { id: '1', title: 'mul', status: 'done' as const, blockedBy: [] },
      { id: '2', title: 'sub', status: 'inProgress' as const, blockedBy: [] },
      { id: '3', title: 'readme', status: 'todo' as const, blockedBy: ['1', '2'] },
      { id: '4', title: 'docs', status: 'todo' as const, blockedBy: ['1'] },
    ]
    expect(tasks.map((t) => taskWord(t, tasks))).toEqual(['Done', 'In progress', 'Waiting', 'To do'])
  })
  it("orders tasks into their plan's steps: each after the last of what it needs (T64)", () => {
    const task = (id: string, blockedBy: string[] = []) => ({ id, title: id, status: 'todo' as const, blockedBy })
    const tasks = [task('docs', ['api', 'plan']), task('api', ['plan']), task('plan'), task('ui'), task('loop', ['loop']), task('gone', ['missing'])]
    expect(taskSteps(tasks).map(({ step, task }) => `${step} ${task.id}`)).toEqual(['1 plan', '1 ui', '1 loop', '1 gone', '2 api', '3 docs'])
  })
})

it('surfaces a stalled sub-agent on Needs you even without an ACP permission request', () => {
  const stalled = agent('worker', { parent: 'lead', kind: 'agy', status: 'running',
    providerIssue: { id: 'retry', reason: 'overload', since: 1, alternatives: ['codex'] } })
  expect(board([agent('lead'), stalled]).needsYou).toEqual([stalled])
  expect(badge(stalled).word).toBe('Needs you')
})
