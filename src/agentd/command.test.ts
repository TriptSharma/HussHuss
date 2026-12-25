import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeAgentAdapter } from '../core/agent/fake'
import { UiClient } from '../core/ui-client'
import type { AgentInfo, Entry } from '../core/ui-protocol'
import { callControl } from '../mcp/server'
import { tempDir, waitUntil } from '../test/helpers'
import { runCommand } from './command'
import { Agentd } from './daemon'
import { Store } from './store'

const command = (script: string) => ({ argv: ['/bin/sh', '-c', script], summary: 'Test shell' })

describe('run_command', () => {
  it('bounds output, reports failures and excludes inherited agent credentials', async () => {
    const run = (script: string) => runCommand(command(script), process.cwd(), new AbortController().signal, () => {})
    expect(await run('printf "%s" "${AGENT_TOKEN-unset}"')).toBe('Exit 0\nunset')
    expect(await run("printf '%09000d' 0")).toBe('Exit 0\n[earlier output omitted]\n' + '0'.repeat(8000))
    await expect(run('echo oops >&2; exit 3')).rejects.toThrow('Exit 3\noops')
  })

  it('interrupts a running process group on abort', async () => {
    const controller = new AbortController()
    await expect(runCommand(command('echo ready; sleep 10'), process.cwd(), controller.signal, () => controller.abort())).rejects.toThrow('cancelled')
  })

  it('requires per-command approval, streams only to watchers and refuses read-only callers', async () => {
    const dir = await tempDir('commands')
    const control = join(dir.path, 'control.sock')
    const ui = join(dir.path, 'ui.sock')
    const fake = Object.assign(new FakeAgentAdapter(undefined, (token, tool, args) => callControl(control, { token, tool, args })), { command })
    const store = Store.open(':memory:')
    const daemon = new Agentd({ adapters: { fake }, store, stamp: 'test', onQuit: () => {} })
    const events: Entry[] = []
    const previews: string[] = []
    await daemon.listenControl(control)
    await daemon.listen(ui)
    const client = await UiClient.connect(ui, {
      agents() {}, backlog() {}, closed() {},
      commandOutput: (_, __, output) => previews.push(output),
      entry: (_, entry) => events.push(entry),
    })
    try {
      const launch = async (readOnly: boolean) => {
        const { id } = await client.call({ type: 'launch', kind: 'fake', name: 'test', workingDirectory: dir.path, readOnly }) as AgentInfo
        await client.call({ type: 'watch', agent: id })
        return id
      }
      const agent = await launch(false)
      const send = (agent: string, script: string) => client.call({ type: 'send', agent, text: 'call run_command ' + JSON.stringify({ command: script }) })
      const results = () => events.flatMap(({ event }) => event.type === 'toolCallFinished' ? [event.result] : [])
      const approve = async (type: 'allow' | 'deny', count: number) => {
        const cards = () => events.flatMap(({ event }) => event.type === 'request' ? [event.request] : [])
        await waitUntil('permission', () => cards().length === count)
        await client.call({ type: 'respond', agent, request: cards().at(-1)!.id, answer: { type } })
      }
      await client.call({ type: 'allowTools', agent, tools: ['*'] })
      await send(agent, 'echo start; sleep 0.5; echo done')
      await approve('allow', 1)
      await waitUntil('preview', () => previews.includes('start\n'))
      expect(results()).toHaveLength(0)
      await waitUntil('exit', () => results().length === 1)
      expect(results()[0]?.output).toBe('Exit 0\nstart\ndone\n')
      await send(agent, 'echo forbidden')
      await approve('deny', 2)
      await waitUntil('denial', () => results().length === 2)
      expect(results()[1]?.isError).toBe(true)
      await send(await launch(true), 'echo forbidden')
      await waitUntil('refusal', () => results().length === 3)
      expect(results()[2]?.output).toContain('unavailable')
    } finally {
      client.close()
      await daemon.close()
      store.close()
      await dir.remove()
    }
  })
})
