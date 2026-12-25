import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { FakeAgentAdapter } from '../core/agent/fake'
import { AgentError, type AgentSession, type LaunchConfig } from '../core/agent/interface'
import { UiClient } from '../core/ui-client'
import type { AgentInfo, CliModels } from '../core/ui-protocol'
import { tempDir, waitUntil } from '../test/helpers'
import { Agentd } from './daemon'
import { Store } from './store'

// The model picker (T69): fake CLIs in the places of Claude Code (the chat's own) and Codex.

class OtherCli extends FakeAgentAdapter {
  signedIn = true
  override listModels = async () => (this.signedIn ? [{ id: 'other-1', label: 'Other 1', isDefault: true, efforts: ['low', 'max'], defaultEffort: 'low' }] : [])
  override async launch(config: LaunchConfig): Promise<AgentSession> {
    if (!this.signedIn) throw new AgentError('launchFailed', 'not signed in')
    return super.launch(config)
  }
}

async function setup() {
  const dir = await tempDir('models')
  const path = join(dir.path, 'ui.sock')
  const store = Store.open(join(dir.path, 'db'))
  const own = new FakeAgentAdapter()
  const other = new OtherCli(['forkAtAnyMessage', 'interrupt'])
  const third = new OtherCli(['forkAtAnyMessage', 'interrupt'])
  third.listModels = async () => [{ id: 'agy-1', label: 'Agy 1', isDefault: true, efforts: ['low'], defaultEffort: 'low' }]
  let agents: AgentInfo[] = []
  let agentd!: Agentd
  let client!: UiClient
  const start = async () => {
    agentd = new Agentd({ adapters: { 'claude-code': own, codex: other, agy: third }, stamp: 's', onQuit: () => undefined, store })
    await agentd.reattach()
    await agentd.listen(path)
    client = await UiClient.connect(path, { agents: (list) => (agents = list), backlog: () => undefined, entry: () => undefined, closed: () => undefined })
  }
  const stop = async () => (await agentd.stopAll(), await agentd.close(), client.close())
  await start()
  const call: UiClient['call'] = (request) => client.call(request)
  const { id } = (await call({ type: 'launch', kind: 'claude-code', name: 'chat', workingDirectory: dir.path })) as AgentInfo
  const info = (agent = id) => agents.find((a) => a.id === agent)!
  const pick = (kind: 'claude-code' | 'codex' | 'agy', model: string, effort?: string, agent = id) => call({ type: 'setModel', agent, kind, model, effort })
  const said = (agent = id) => store.entries(agent).map(({ event }) => (event.type === 'textDelta' ? event.text : event.type === 'messageFinished' ? '\n' : '')).join('')
  /** Sends `text` and returns the reply to it. */
  const ask = async (text: string, agent = id) => {
    const before = said(agent).length
    const turns = () => store.entries(agent).filter(({ event }) => event.type === 'turnFinished').length
    const ended = turns()
    await call({ type: 'send', agent, text })
    await waitUntil('its answer', () => turns() > ended && info(agent).status === 'idle')
    return said(agent).slice(before).trim()
  }
  const yours = () => store.entries(id).flatMap(({ event }) => (event.type === 'userMessage' ? [event.message] : []))
  return { dir, store, own, other, call, id, info, pick, ask, yours, restart: async () => (await stop(), await start()), done: async () => (await stop(), store.close(), await dir.remove()) }
}

it('lists the models of the CLIs signed in now, and leaves out one that fails', async () => {
  const { call, own, other, done } = await setup()
  try {
    const kinds = async () => ((await call({ type: 'models' })) as CliModels[]).map(({ kind, models }) => [kind, ...models.map((m) => m.id)])
    expect(await kinds()).toEqual([['claude-code', 'fake-1', 'fake-small'], ['codex', 'other-1'], ['agy', 'agy-1']])
    other.signedIn = false
    expect(await kinds()).toEqual([['claude-code', 'fake-1', 'fake-small'], ['agy', 'agy-1']])
    other.signedIn = true
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    own.listModels = () => Promise.reject(new Error('no answer'))
    expect(await kinds()).toEqual([['codex', 'other-1'], ['agy', 'agy-1']])
  } finally { await done() }
})

it("changes the chat's own model and effort at once, and keeps them through a restart and a fork", async () => {
  const { call, id, info, pick, ask, store, restart, done } = await setup()
  try {
    expect(await ask('model')).toBe('default default')
    await pick('claude-code', 'fake-1', 'high')
    expect(await ask('model')).toBe('fake-1 high')
    expect(info()).toMatchObject({ kind: 'claude-code', model: 'fake-1', effort: 'high' })
    expect(info().next).toBeUndefined()
    await restart()
    expect(info()).toMatchObject({ status: 'done', model: 'fake-1', effort: 'high' })
    await pick('claude-code', 'fake-small') // an ended chat takes it when it resumes
    expect(await ask('model')).toBe('fake-small default')
    const message = store.entries(id).findLast(({ event }) => event.type === 'messageFinished')!.event as { id: string }
    await pick('claude-code', 'fake-1', 'low')
    const fork = (await call({ type: 'fork', agent: id, message: message.id })) as AgentInfo
    expect(await ask('model', fork.id)).toBe('fake-1 low')
  } finally { await done() }
})

it("moves the chat to another CLI's model at your next message, with its history", async () => {
  const { id, info, pick, ask, yours, store, done } = await setup()
  try {
    await ask('remember plum')
    await pick('codex', 'other-1', 'max')
    expect(info()).toMatchObject({ kind: 'claude-code', next: { kind: 'codex', model: 'other-1', effort: 'max' } }) // nothing started yet
    const reply = await ask('what was it?')
    // The new CLI got the history and your message; the chat shows only what you wrote.
    expect(reply).toMatch(/moved this chat to you[^]*remember plum[^]*to answer now:\nwhat was it\?$/)
    expect(yours().map((m) => m.text)).toEqual(['remember plum', 'what was it?'])
    expect(info()).toMatchObject({ kind: 'codex', model: 'other-1', effort: 'max', handoff: { task: null, previous: 'claude-code', current: 'codex', strategy: 'D' } })
    expect(info().next).toBeUndefined()
    expect(await ask('model')).toBe('other-1 max')
    // A fork from before the switch starts on the CLI that wrote it; and the chat can move back.
    expect(store.sessionBefore(id, 3)).toMatchObject({ kind: 'claude-code' })
    await pick('claude-code', 'fake-1')
    expect(await ask('and now?')).toContain('what was it?')
    expect(info()).toMatchObject({ kind: 'claude-code', model: 'fake-1' })
  } finally { await done() }
})

it('starts an unused or ended chat on the other CLI, and drops the pick when you pick its own again', async () => {
  const { call, id, info, pick, ask, done } = await setup()
  try {
    await pick('codex', 'other-1')
    await pick('claude-code', 'fake-1')
    expect(info().next).toBeUndefined()
    await pick('codex', 'other-1')
    expect(await ask('hello')).toBe('echo: hello') // no history to give
    expect(info().kind).toBe('codex')
    await call({ type: 'stop', agent: id })
    await pick('claude-code', 'fake-small')
    expect(await ask('hello again')).toContain('echo: [HussHuss handoff]')
    expect(info()).toMatchObject({ kind: 'claude-code', status: 'idle' })
  } finally { await done() }
})

it('leaves a running turn on its CLI, and goes back to it when the other one fails to start', async () => {
  const { call, id, info, pick, ask, other, yours, done } = await setup()
  try {
    await call({ type: 'send', agent: id, text: 'slow' })
    await waitUntil('busy', () => info().status === 'running')
    await pick('codex', 'other-1')
    await call({ type: 'send', agent: id, text: 'mid-turn' }) // the running CLI reads it
    await waitUntil('done', () => info().status === 'idle')
    expect(info()).toMatchObject({ kind: 'claude-code', next: { kind: 'codex' } })
    expect(yours().at(-1)).toMatchObject({ text: 'mid-turn', midTurn: true })
    other.signedIn = false
    await expect(call({ type: 'send', agent: id, text: 'over to you' })).rejects.toThrow('not signed in')
    expect(info()).toMatchObject({ kind: 'claude-code', status: 'idle' })
    await pick('claude-code', 'fake-1')
    expect(await ask('model')).toBe('fake-1 default')
  } finally { await done() }
})

it('restarts an agent whose runner is from a build before the picker, only between turns', async () => {
  const { call, id, info, pick, ask, own, restart, done } = await setup()
  try {
    const resume = own.resume.bind(own)
    let old = true
    own.resume = async (ref, config) => {
      const session = await resume(ref, config)
      if (old) session.configure = () => Promise.reject(new AgentError('notSupported', 'configure'))
      old = false
      return session
    }
    await ask('remember plum')
    await restart()
    await call({ type: 'send', agent: id, text: 'slow' })
    await waitUntil('busy', () => info().status === 'running')
    await expect(pick('claude-code', 'fake-small')).rejects.toThrow(/older HussHuss/)
    expect(info().model).toBeUndefined()
    await waitUntil('done', () => info().status === 'idle')
    await pick('claude-code', 'fake-small')
    expect(await ask('model')).toBe('fake-small default')
    expect(await ask('recall')).toBe('plum')
  } finally { await done() }
})

it('hands a chat over to a third CLI (agy) and back', async () => {
  const { info, pick, ask, done } = await setup()
  try {
    await ask('remember plum')
    await pick('agy', 'agy-1', 'low')
    expect(await ask('what was it?')).toContain('remember plum')
    expect(info()).toMatchObject({ kind: 'agy', model: 'agy-1', handoff: { previous: 'claude-code', current: 'agy' } })
    await pick('claude-code', 'fake-1')
    await ask('and now?')
    expect(info()).toMatchObject({ kind: 'claude-code', handoff: { previous: 'agy', current: 'claude-code' } })
  } finally { await done() }
})
