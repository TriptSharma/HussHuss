import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { Running, configFor, messageIDs } from '../../test/agent-harness'
import { FakeAgentAdapter } from './fake'
import { type AgentEvent, type AgentStatus, type Capability, type RequestKind, type UserRequest, AgentStatusTracker, accepts } from './interface'

describe('AgentStatusTracker', () => {
  it('follows the events', () => {
    const tracker = new AgentStatusTracker()
    const permission: UserRequest = { id: 'p', kind: { type: 'permission', tool: 'Bash', summary: 'ls', inputJSON: '{}' } }
    const question: UserRequest = { id: 'q', kind: { type: 'question', questions: [{ text: 'Which?', options: [], multiSelect: false }] } }
    const steps: [AgentEvent, AgentStatus][] = [
      [{ type: 'turnStarted' }, 'running'],
      [{ type: 'request', request: question }, 'waitingInput'],
      [{ type: 'request', request: permission }, 'waitingPermission'], // a permission outranks a question
      [{ type: 'requestResolved', id: 'p' }, 'waitingInput'],
      [{ type: 'requestResolved', id: 'q' }, 'running'],
      [{ type: 'turnFinished', outcome: { type: 'completed' } }, 'idle'],
      [{ type: 'ended', end: { type: 'stopped' } }, 'done'],
    ]
    for (const [event, status] of steps) {
      tracker.apply(event)
      expect(tracker.status, `after ${event.type}`).toBe(status)
    }
    tracker.apply({ type: 'ended', end: { type: 'crashed', exitStatus: 1, message: 'boom' } })
    expect(tracker.status).toBe('failed')
  })
})

describe('accepts', () => {
  it('takes only answers that match the request', () => {
    const permission: RequestKind = { type: 'permission', tool: 'Bash', summary: 'ls', inputJSON: '{}' }
    const twoQuestions: RequestKind = {
      type: 'question',
      questions: [
        { text: 'A?', options: [], multiSelect: false },
        { text: 'B?', options: [], multiSelect: false },
      ],
    }
    const plan: RequestKind = { type: 'plan', plan: 'p' }
    expect(accepts(permission, { type: 'allow' }) && accepts(permission, { type: 'deny' })).toBe(true)
    expect(accepts(permission, { type: 'approvePlan' })).toBe(false)
    expect(accepts(twoQuestions, { type: 'answers', answers: ['x', 'y'] })).toBe(true)
    expect(accepts(twoQuestions, { type: 'answers', answers: ['x'] })).toBe(false)
    expect(accepts(plan, { type: 'requestChanges', feedback: 'shorter' })).toBe(true)
    expect(accepts(plan, { type: 'allow' })).toBe(false)
  })
})

describe('FakeAgentAdapter', () => {
  it.each([
    ['forkAtTurnEnd', false],
    ['forkAtAnyMessage', true],
  ] as [Capability, boolean][])('with %s, forks mid-turn: %s', async (capability, allowed) => {
    const adapter = new FakeAgentAdapter([capability])
    const agent = new Running(await adapter.launch(configFor(tmpdir())), 5_000)
    const [first, second] = messageIDs(await agent.turn('tool')) // two messages around the tool call
    if (!first || !second) throw new Error('expected two messages')
    const midTurn = adapter.fork(agent.session.ref, first, configFor(tmpdir()))
    if (allowed) await midTurn
    else await expect(midTurn).rejects.toMatchObject({ code: 'forkPointNotSupported' })
    await adapter.fork(agent.session.ref, second, configFor(tmpdir()))
    await agent.session.stop()
  })
})
