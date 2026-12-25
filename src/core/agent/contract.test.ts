import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { tempDir, waitUntil } from '../../test/helpers'
import { FakeAgentAdapter } from './fake'
import { Running, configFor, isType, message, messageIDs, textOf } from '../../test/agent-harness'
import { claudeAvailable, claudeSubject } from '../../test/claude-subject'
import { codexAvailable, codexSubject } from '../../test/codex-subject'
import { agyAvailable, agySubject } from '../../test/agy-subject'
import { type AgentAdapter, type Answer, type Capability, type MessageID, AgentStatusTracker, canFork } from './interface'

// The agent contract (DESIGN.md §4): one suite every adapter must pass. Each adapter brings a subject
// with prompts that make its agent do each behaviour; the checks are the same for all. The Claude Code
// (T11), Codex (T17) and agy (G3) adapters add their subjects to `subjects`.

export interface ContractSubject {
  name: string
  makeAdapter(): AgentAdapter
  turnTimeoutMs: number
  setup?(): Promise<void>
  teardown?(): Promise<void>
  /** The agent replies with `word` and nothing else. */
  reply(word: string): string
  /** The agent writes `note.txt` containing "hi" in its working directory. */
  writeNote: string
  /** The agent calls a tool that needs permission. */
  needsPermission: string
  /** The agent asks one built-in question with options, then replies with the chosen option. */
  asksQuestion: string
  /** The agent asks to approve a plan. */
  proposesPlan: string
  /** A long streamed reply, to interrupt. */
  slowReply: string
  remember(word: string): string
  /** The agent replies with every word it was asked to remember. */
  recall: string
}

const fakeSubject = (name: string, capabilities: Capability[]): ContractSubject => ({
  name,
  makeAdapter: () => new FakeAgentAdapter(capabilities),
  turnTimeoutMs: 5_000,
  reply: (word) => `reply ${word}`,
  writeNote: 'tool',
  needsPermission: 'permission',
  asksQuestion: 'question',
  proposesPlan: 'plan',
  slowReply: 'slow',
  remember: (word) => `remember ${word}`,
  recall: 'recall',
})

const subjects: ContractSubject[] = [
  fakeSubject('fake, like Claude Code', ['forkAtAnyMessage', 'planApproval', 'builtInQuestions', 'interrupt']),
  fakeSubject('fake, like Codex', ['forkAtTurnEnd', 'interrupt']),
  fakeSubject('fake, no fork or interrupt', []),
  ...(claudeAvailable ? [claudeSubject()] : []),
  ...(codexAvailable ? [codexSubject()] : []),
  ...(agyAvailable ? [agySubject()] : []),
]

// The contract

describe.each(subjects)('agent contract: $name', (subject) => {
  const cleanups: (() => Promise<unknown>)[] = []
  beforeAll(async () => {
    vi.setConfig({ testTimeout: subject.turnTimeoutMs * 4 })
    await subject.setup?.()
  })
  afterAll(async () => {
    vi.resetConfig()
    await subject.teardown?.()
  })
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  async function launch(readOnly = false): Promise<{ adapter: AgentAdapter; agent: Running; dir: string }> {
    const adapter = subject.makeAdapter()
    const dir = await tempDir('agent contract')
    const session = await adapter.launch({ ...configFor(dir.path), readOnly })
    cleanups.push(dir.remove, () => session.stop())
    return { adapter, agent: new Running(session, subject.turnTimeoutMs), dir: dir.path }
  }

  it('streams a reply in order', async () => {
    const { agent } = await launch()
    const events = await agent.turn(subject.reply('PINEAPPLE'))

    expect(events[0]).toEqual({ type: 'userMessage', message: message(subject.reply('PINEAPPLE')) })
    expect(events[1]).toEqual({ type: 'turnStarted' })
    expect(events.at(-1)).toMatchObject({ type: 'turnFinished', outcome: { type: 'completed' } })
    expect(textOf(events)).toContain('PINEAPPLE')
    for (const id of messageIDs(events)) {
      const start = events.findIndex((e) => e.type === 'messageStarted' && e.id === id)
      const finish = events.findIndex((e) => e.type === 'messageFinished' && e.id === id)
      events.forEach((e, i) => {
        if (e.type === 'textDelta' && e.id === id) expect(start < i && i < finish).toBe(true)
      })
    }
    const tracker = new AgentStatusTracker()
    events.forEach((e) => tracker.apply(e))
    expect(tracker.status).toBe('idle')
  })

  it('makes a tool call that writes the file', async () => {
    const { agent, dir } = await launch()
    const events = await agent.turn(subject.writeNote, (r) => (r.kind.type === 'permission' ? { type: 'allow' } : undefined))
    const call = events.find(isType('toolCallStarted'))?.call
    expect(call).toBeDefined()
    const result = events.find((e) => e.type === 'toolCallFinished' && e.id === call?.id)
    expect(result).toMatchObject({ result: { isError: false } })
    expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toContain('hi')
  })

  it('lets a permission be allowed or denied', async () => {
    const { agent } = await launch()
    for (const answer of [{ type: 'allow' }, { type: 'deny', reason: 'not now' }] satisfies Answer[]) {
      const start = agent.events.length
      await agent.session.send(message(subject.needsPermission))
      const { request } = await agent.waitFor('permission request', isType('request'), start)
      expect(request.kind.type).toBe('permission')

      const tracker = new AgentStatusTracker()
      agent.events.slice(start).forEach((e) => tracker.apply(e))
      expect(tracker.status).toBe('waitingPermission')

      await expect(agent.session.respond(request.id, { type: 'approvePlan' })).rejects.toMatchObject({ code: 'answerDoesNotMatchRequest' })
      await agent.session.respond(request.id, answer)
      await expect(agent.session.respond(request.id, answer)).rejects.toMatchObject({ code: 'unknownRequest' })
      await agent.waitFor('request resolved', (e) => e.type === 'requestResolved' && e.id === request.id, start)
      await agent.waitFor('turn finished', isType('turnFinished'), start)
    }
  })

  it('answers a question with an option, even when read-only', async ({ skip }) => {
    const { adapter, agent } = await launch(true) // the main agent is read-only and must still ask
    if (!adapter.capabilities.has('builtInQuestions')) return skip('no built-in questions')
    const events = await agent.turn(subject.asksQuestion, (r) =>
      r.kind.type === 'question' ? { type: 'answers', answers: r.kind.questions.map((q) => q.options.at(-1)?.label ?? 'blue') } : undefined,
    )
    const kind = events.find(isType('request'))?.request.kind
    if (kind?.type !== 'question') throw new Error('no question was asked')
    const chosen = kind.questions[0]?.options.at(-1)?.label ?? ''
    expect(chosen).not.toBe('')
    expect(textOf(events).toLowerCase()).toContain(chosen.toLowerCase())
  })

  it('revises a plan, then approves it', async ({ skip }) => {
    const { adapter, agent } = await launch()
    if (!adapter.capabilities.has('planApproval')) return skip('no plan approval')
    let plans = 0
    const events = await agent.turn(subject.proposesPlan, (r) => {
      if (r.kind.type === 'permission') return { type: 'allow' }
      if (r.kind.type !== 'plan') return undefined
      plans += 1
      return plans === 1 ? { type: 'requestChanges', feedback: 'Make it shorter.' } : { type: 'approvePlan' }
    })
    expect(plans).toBeGreaterThanOrEqual(2)
    expect(events.at(-1)).toMatchObject({ type: 'turnFinished', outcome: { type: 'completed' } })
  })

  it('interrupts the turn, not the agent', async () => {
    const { adapter, agent } = await launch()
    if (!adapter.capabilities.has('interrupt')) {
      await expect(agent.session.interrupt()).rejects.toMatchObject({ code: 'notSupported' })
      return
    }
    await agent.session.interrupt() // idle: does nothing

    const start = agent.events.length
    await agent.session.send(message(subject.slowReply))
    await agent.waitFor('streaming', isType('textDelta'), start)
    await agent.session.interrupt()
    await agent.waitFor('interrupted turn', (e) => e.type === 'turnFinished' && e.outcome.type === 'interrupted', start)

    expect(textOf(await agent.turn(subject.reply('AFTERWARDS')))).toContain('AFTERWARDS')
  })

  it('withdraws open requests on interrupt', async ({ skip }) => {
    const { adapter, agent } = await launch()
    if (!adapter.capabilities.has('interrupt')) return skip('no interrupt')
    await agent.session.send(message(subject.needsPermission))
    const { request } = await agent.waitFor('permission request', isType('request'))
    await agent.session.interrupt()
    await agent.waitFor('request withdrawn', (e) => e.type === 'requestResolved' && e.id === request.id)
    await agent.waitFor('interrupted turn', (e) => e.type === 'turnFinished' && e.outcome.type === 'interrupted')
    await expect(agent.session.respond(request.id, { type: 'allow' })).rejects.toMatchObject({ code: 'unknownRequest' })
  })

  it('answers messages sent during a turn', async () => {
    const { agent } = await launch()
    await agent.session.send(message(subject.reply('FIRST')))
    await agent.session.send(message(subject.reply('SECOND')))
    await agent.waitFor('second message delivered', (e) => e.type === 'userMessage' && e.message.text === subject.reply('SECOND'))
    await waitUntil(
      'both answered',
      () => {
        const tracker = new AgentStatusTracker()
        agent.events.forEach((e) => tracker.apply(e))
        return tracker.status === 'idle' && textOf(agent.events).includes('SECOND')
      },
      subject.turnTimeoutMs,
    )
    expect(agent.events.filter(isType('userMessage')).map((e) => e.message.text)).toEqual([subject.reply('FIRST'), subject.reply('SECOND')])
  })

  it('ends the session on stop', async () => {
    const { agent } = await launch()
    await agent.turn(subject.reply('BYE'))
    await agent.session.stop()
    await waitUntil('events finished', () => agent.finished, subject.turnTimeoutMs)
    expect(agent.events.at(-1)).toEqual({ type: 'ended', end: { type: 'stopped' } })
    await expect(agent.session.send(message('hello'))).rejects.toMatchObject({ code: 'sessionEnded' })
    await agent.session.stop() // a second stop is fine
  })

  it('keeps the history on resume', async () => {
    const { adapter, agent, dir } = await launch()
    await agent.turn(subject.remember('AZALEA'))
    await agent.session.stop()

    const session = await adapter.resume(agent.session.ref, configFor(dir))
    cleanups.push(() => session.stop())
    expect(session.ref).toEqual(agent.session.ref)
    expect(textOf(await new Running(session, subject.turnTimeoutMs).turn(subject.recall))).toContain('AZALEA')
  })

  it('forks with the history up to the message', async () => {
    const { adapter, agent, dir } = await launch()
    const turnEnds: MessageID[] = []
    for (const word of ['AZALEA', 'BIRCH', 'CEDAR']) {
      const last = messageIDs(await agent.turn(subject.remember(word))).at(-1)
      if (!last) throw new Error('no agent message')
      turnEnds.push(last)
    }
    const forkPoint = turnEnds[1]!
    if (!canFork(adapter.capabilities)) {
      await expect(adapter.fork(agent.session.ref, forkPoint, configFor(dir))).rejects.toMatchObject({ code: 'notSupported' })
      return
    }
    const session = await adapter.fork(agent.session.ref, forkPoint, configFor(dir))
    cleanups.push(() => session.stop())
    expect(session.ref).not.toEqual(agent.session.ref)
    const forkRecall = textOf(await new Running(session, subject.turnTimeoutMs).turn(subject.recall))
    expect(forkRecall).toContain('AZALEA')
    expect(forkRecall).toContain('BIRCH')
    expect(forkRecall).not.toContain('CEDAR')
    expect(textOf(await agent.turn(subject.recall))).toContain('CEDAR') // the original is unchanged
  })
})
