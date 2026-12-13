import { describe, expect, it } from 'vitest'
import type { AgentEvent, Answer } from '../core/agent/interface'
import { teamLog } from './team'

const members = [{ id: 'lead', name: 'lead' }, { id: 'mul', name: 'mul', parent: 'lead' }, { id: 'sub', name: 'sub', parent: 'lead' }, { id: 'carol', name: 'carol', parent: 'sub' }]
let at = 0
const row = (agent: string, event: AgentEvent, answer?: Answer) => ({ agent, at: ++at, entry: { event, ...(answer && { answer }) } })
const say = (agent: string, author: 'user' | 'parent' | 'system', text: string) => row(agent, { type: 'userMessage', message: { author, text } })
const call = (agent: string, id: string, name: string, input: object, output: string) => [
  row(agent, { type: 'toolCallStarted', call: { id, name: `mcp__husshuss__${name}`, summary: '', inputJSON: JSON.stringify(input) } }),
  row(agent, { type: 'toolCallFinished', id, result: { output, isError: false } }),
]
const ask = { type: 'question' as const, questions: [{ text: 'Which?', options: [], multiSelect: false }] }

describe('teamLog', () => {
  it('reads who told whom what from the agents’ events', () => {
    const log = teamLog(
      [
        say('lead', 'user', 'Add mul and sub'),
        say('mul', 'parent', 'Write mul'),
        say('sub', 'parent', 'Write sub'),
        ...call('lead', 'h', 'spawn_agent', { name: 'readme', task: 'Write a README' }, 'Held sub-agent "readme" with agent_id r1: it starts once mul is merged.'),
        ...call('lead', 'w0', 'wait_for_agent', { agent_id: 'mul' }, 'mul is still working after 600 seconds. Call wait_for_agent again to keep waiting.'),
        ...call('lead', 'w1', 'wait_for_agent', { agent_id: 'mul' }, 'mul done'),
        say('lead', 'system', 'Sub-agent "mul" (agent_id mul) finished:\n\nmul done\n\nSub-agent "sub" (agent_id sub) finished:\n\nsub done'),
        say('lead', 'system', 'mul merged into the session branch.'),
        say('sub', 'parent', 'Reuse _check()'),
        say('carol', 'parent', 'From lead:\n\nSpell it backwards'),
        row('sub', { type: 'request', request: { id: 'q', kind: ask } }),
        row('sub', { type: 'requestResolved', id: 'q' }, { type: 'answers', answers: ['Red'] }),
        say('sub', 'user', 'Use pytest -q'),
      ],
      members,
    )
    expect(log.map(({ from, to, kind, text, toName }) => [from, to, kind, text, ...(toName ? [toName] : [])])).toEqual([
      ['you', 'lead', 'you', 'Add mul and sub'],
      ['lead', 'mul', 'task', 'Write mul'],
      ['lead', 'sub', 'task', 'Write sub'],
      ['lead', 'r1', 'held', 'Write a README', 'readme'],
      ['mul', 'lead', 'result', 'mul done'],
      ['sub', 'lead', 'result', 'sub done'],
      ['husshuss', 'lead', 'note', 'mul merged into the session branch.'],
      ['lead', 'sub', 'message', 'Reuse _check()'],
      ['lead', 'carol', 'task', 'Spell it backwards'],
      ['sub', 'you', 'asks', ''],
      ['you', 'sub', 'answer', ''],
      ['you', 'sub', 'you', 'Use pytest -q'],
    ])
  })

  it("gives each message what its receiver's model calls took until its next message (T61)", () => {
    const used = (agent: string, input: number) => row(agent, { type: 'usage', usage: { input, cachedInput: 0, output: 10 }, ms: 100 })
    const log = teamLog(
      [
        say('lead', 'user', 'Add mul'),
        used('lead', 1000),
        say('mul', 'parent', 'Write mul'),
        used('lead', 1100), // the lead's call after it spawned mul: still your message's
        row('mul', { type: 'request', request: { id: 'p', kind: { type: 'permission', tool: 'Write', summary: 'mul.py', inputJSON: '{}' } } }),
        row('mul', { type: 'requestResolved', id: 'p' }, { type: 'allow' }),
        used('mul', 500), // the call that asked reports after your answer: still the task's
        used('mul', 600),
        ...call('lead', 'w1', 'wait_for_agent', { agent_id: 'mul' }, 'mul done'),
        used('lead', 1200),
      ],
      members,
    )
    expect(log.map(({ from, to, spent }) => [from, to, spent && [spent.input, spent.output, spent.calls]])).toEqual([
      ['you', 'lead', [2100, 20, 2]],
      ['lead', 'mul', [1100, 20, 2]],
      ['mul', 'you', undefined],
      ['you', 'mul', undefined],
      ['mul', 'lead', [1200, 10, 1]],
    ])
  })
})
