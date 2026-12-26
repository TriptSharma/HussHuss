import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FakeAgentAdapter } from '../core/agent/fake'
import type { ProviderIssue } from '../core/agent/interface'
import { UiClient } from '../core/ui-client'
import type { AgentInfo } from '../core/ui-protocol'
import { tempDir, waitUntil } from '../test/helpers'
import { Agentd } from './daemon'
import { Store } from './store'

it('offers a user-controlled handoff, ignores stale clicks and switches a taskless chat in place', async () => {
  const dir = await tempDir('provider')
  const socket = join(dir.path, 'ui.sock')
  let notify: ((issue: ProviderIssue) => void) | undefined
  let pending = Promise.withResolvers<{ text: string }>()
  const agy = Object.assign(new FakeAgentAdapter(undefined, () => pending.promise), {
    monitorProvider(_id: string, report: (issue: ProviderIssue) => void) {
      notify = report
      return { progress() {}, close() { notify = undefined } }
    },
  })
  const store = Store.open(':memory:')
  const daemon = new Agentd({ adapters: { agy, codex: new FakeAgentAdapter() }, store, stamp: 'test', onQuit() {} })
  await daemon.listen(socket)
  let info: AgentInfo | undefined
  const client = await UiClient.connect(socket, { agents: list => { info = list[0] }, backlog() {}, entry() {}, closed() {} })
  try {
    const { id: agent } = await client.call({ type: 'launch', kind: 'agy', name: 'Test', workingDirectory: dir.path }) as AgentInfo
    const start = async (reason: ProviderIssue = 'quota') => {
      pending = Promise.withResolvers<{ text: string }>()
      await client.call({ type: 'send', agent, text: 'call test {}' })
      await waitUntil('turn started', () => !!notify && info?.status === 'running')
      notify!(reason)
      await waitUntil('choice', () => !!info?.providerIssue)
      return info!.providerIssue!
    }
    const first = await start()
    expect(first.alternatives).toEqual(['codex'])
    expect(info?.kind).toBe('agy')
    await client.call({ type: 'providerChoice', agent, issue: first.id, choice: 'dismiss' })
    expect(info?.status).toBe('running')
    expect(info?.providerIssue).toBeUndefined()
    pending.resolve({ text: 'recovered' })
    await waitUntil('recovered', () => info?.status === 'idle')
    const second = await start()
    await expect(client.call({ type: 'providerChoice', agent, issue: first.id, choice: 'codex' })).rejects.toThrow('no longer active')
    await client.call({ type: 'providerChoice', agent, issue: second.id, choice: 'stop' })
    await waitUntil('stopped', () => info?.status === 'idle')
    const warning = await start('overload')
    await waitUntil('first 503 cancels the turn', () => info?.status === 'idle')
    expect(info?.providerIssue).toEqual(warning)
    expect(warning.reason).toBe('overload')
    await client.call({ type: 'providerChoice', agent, issue: info!.providerIssue!.id, choice: 'codex' })
    await waitUntil('continued', () => info?.kind === 'codex' && info.status === 'idle')
    expect(info).toMatchObject({ id: agent, workingDirectory: dir.path, handoff: { trigger: 'manual', previous: 'agy', current: 'codex' } })
    expect(info?.providerIssue).toBeUndefined()
  } finally {
    client.close()
    await daemon.close()
    store.close()
    await dir.remove()
  }
})
