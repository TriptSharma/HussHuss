import { expect, it } from 'vitest'
import type { AgentEvent } from '../core/agent/interface'
import { elapsed } from './performance'
import { emptyTranscript, reduce } from './transcript'

const entry = (at: number, event: AgentEvent) => ({ at, event, status: 'running' as const })
const start = (at: number, id: string, command = 'ls') => entry(at, {
  type: 'toolCallStarted', call: { id, name: 'husshuss.run_command', inputJSON: JSON.stringify({ command }), summary: command },
})
const finish = (at: number, id: string) => entry(at, { type: 'toolCallFinished', id, result: { output: '', isError: id === 'b' } })

it('counts parallel tools once, separates approvals, and excludes time between turns', () => {
  const backlog = [
    entry(0, { type: 'turnStarted' }),
    entry(100, { type: 'usage', usage: { input: 10, output: 2, cachedInput: 3 }, ms: 100 }),
    start(100, 'a', 'for m in a b; do probe; sleep 45; done'),
    start(100, 'b'),
    entry(200, { type: 'request', request: { id: 'p', kind: { type: 'permission', tool: 'run_command', summary: '', inputJSON: '{}' } } }),
    entry(400, { type: 'requestResolved', id: 'p' }),
    finish(500, 'a'), finish(800, 'b'),
    entry(900, { type: 'turnFinished', outcome: { type: 'completed' } }),
    entry(5000, { type: 'turnStarted' }), start(5100, 'c'),
  ]
  const replay = reduce(emptyTranscript, { backlog })
  const live = backlog.reduce((state, entry) => reduce(state, { entry }), emptyTranscript)
  expect(live.timing).toEqual(replay.timing)
  expect(elapsed(live.timing!, 5300)).toMatchObject({
    wall: 1200, tools: 700, waiting: 200, model: 100, modelCalls: 1, toolCalls: 3, flagged: 1, errors: 1,
  })
  const stopped = reduce(live, { entry: entry(5300, { type: 'ended', end: { type: 'stopped' } }) })
  expect(elapsed(stopped.timing!, 9000)).toMatchObject({ wall: 1200, tools: 700, active: undefined })
  expect(live.timing?.active?.tools.has('c')).toBe(true)
})
