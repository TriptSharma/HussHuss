import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FakeAgentAdapter } from '../core/agent/fake'
import { UiClient } from '../core/ui-client'
import type { AgentInfo, Entry } from '../core/ui-protocol'
import { callControl } from '../mcp/server'
import { canSandbox, tempDir, waitUntil } from '../test/helpers'
import { commandOptions, QuotaError, runCommand } from './command'
import { commandPlan as command } from './command-safety'
import { Agentd } from './daemon'
import { Store } from './store'

describe('run_command', () => {
  it('flags the G3 wait loops before launch and lets users review intentional delays', () => {
    for (const script of ['probe & PID=$!; sleep 100; kill $PID', 'for t in a b; do test-suite "$t"; sleep 20; done', 'while kill -0 "$pid"; do sleep 1; done']) {
      expect(() => commandOptions(script, {})).toThrow('timeout_seconds')
      expect(commandOptions(script, { wait_reason: 'test backoff' }).wait).toBeTruthy()
    }
    for (const script of ['for url in a b; do curl "$url"; done', 'sleep 0.5', "echo 'sleep 100'", 'npm test # sleep 10', "cat <<'END'\nsleep 20\nEND", 'npm test && npm run typecheck'])
      expect(commandOptions(script, {}).wait).toBeUndefined()
    for (const timeout_seconds of [0, 0.1, 1801, '10']) expect(() => commandOptions('ls', { timeout_seconds })).toThrow('timeout_seconds')
  })

  it.runIf(canSandbox)('stops terminal quota errors early, but lets transient errors recover', async () => {
    const run = (script: string) => runCommand(command(script), process.cwd(), new AbortController().signal, () => {}, 1)
    await expect(run('echo "Error 429: daily quota exceeded" >&2; sleep 10')).rejects.toBeInstanceOf(QuotaError)
    await expect(run('echo "Error 429: retry in 1 second" >&2; echo recovered')).resolves.toContain('recovered')
    await expect(run('echo "Error 503: high demand" >&2; sleep 10')).rejects.toThrow('execution deadline')
  })

  it.runIf(canSandbox)('bounds output, reports failures and excludes inherited agent credentials', async () => {
    const run = (script: string) => runCommand(command(script), process.cwd(), new AbortController().signal, () => {})
    expect(await run('printf "%s" "${AGENT_TOKEN-unset}"')).toBe('Exit 0\nunset')
    expect(await run("printf '%09000d' 0")).toBe('Exit 0\n[earlier output omitted]\n' + '0'.repeat(8000))
    await expect(run('echo oops >&2; exit 3')).rejects.toThrow('Exit 3\noops')
  })

  it.runIf(canSandbox)('sends repeated silent heartbeats only to the preview and stops at exit', async () => {
    vi.useFakeTimers()
    try {
      const previews: string[] = []
      const result = runCommand(command('sleep 0.1; echo done'), process.cwd(), new AbortController().signal, text => previews.push(text))
      // The sandbox prepares its private home asynchronously. Keep virtual time
      // frozen until the runner has installed its heartbeat and deadline.
      await vi.waitUntil(() => vi.getTimerCount() >= 2, { interval: 0 })
      vi.advanceTimersByTime(9999)
      expect(previews).toEqual([])
      vi.advanceTimersByTime(10001)
      expect(previews).toEqual(['Still running · 10s elapsed', 'Still running · 20s elapsed'])
      await expect(result).resolves.toBe('Exit 0\ndone\n')
      vi.advanceTimersByTime(30000)
      expect(previews).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it.runIf(canSandbox)('interrupts a running process group on abort', async () => {
    const controller = new AbortController()
    await expect(runCommand(command('echo ready; sleep 10'), process.cwd(), controller.signal, () => controller.abort())).rejects.toThrow('cancelled')
  })

  it.runIf(canSandbox)('approves inspections, asks for scripts, streams only to watchers and refuses read-only callers', async () => {
    const dir = await tempDir('commands')
    const control = join(dir.path, 'control.sock')
    const ui = join(dir.path, 'ui.sock')
    // Simulate repeated calls in one turn without invoking a model.
    const fake = Object.assign(new FakeAgentAdapter(undefined, async (token, tool, args) => {
      const call = () => callControl(control, { token, tool, args })
      const attempts = args.command === 'exit 7' ? 4 : args.command === quota ? 2 : 1
      for (let i = 1; i < attempts; i++) await call()
      return call()
    }), { managedCommands: true })
    const quota = 'echo "Error 429: daily quota exceeded" >&2; exit 1'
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
      await send(agent, 'sleep 45')
      await waitUntil('preflight', () => results().length === 4)
      expect(results()[3]?.output).toContain('wait_reason')
      await send(agent, 'exit 7')
      for (const card of [3, 4, 5]) await approve('allow', card)
      await waitUntil('budget', () => results().length === 5)
      expect(results()[4]?.output).toContain('three times')
      await send(agent, quota)
      await approve('allow', 6)
      await waitUntil('quota', () => results().length === 6)
      expect(results()[5]?.output).toContain('Quota exhausted for this command')
      await send(agent, quota)
      await approve('deny', 7)
      await approve('deny', 8)
      await waitUntil('budget reset', () => results().length === 7)
      expect(results()[6]?.output).toContain('denied')
      await send(agent, 'pwd')
      await waitUntil('automatic inspection', () => results().length === 8)
      expect(results()[7]?.output).toContain('Exit 0')
      expect(events.filter(({ event }) => event.type === 'request')).toHaveLength(8)

      // The wildcard alone didn't approve any shell scripts above.
      const cards = () => events.flatMap(({ event }) => event.type === 'request' ? [event.request] : [])
      await send(agent, 'echo first')
      await waitUntil('shell prompt', () => cards().length === 9)
      await client.call({ type: 'allowTools', agent, tools: ['*', 'run_command'] })
      await waitUntil('approved pending command', () => results().length === 9)
      expect(results().at(-1)?.output).toContain('first')
      const start = events.length
      await send(agent, 'echo second')
      await waitUntil('session command', () => results().length === 10)
      expect(results().at(-1)?.output).toContain('second')
      expect(events.slice(start).map(e => e.status)).not.toContain('waitingPermission')
      expect(events.slice(start).find(e => e.event.type === 'requestResolved')?.answer).toEqual({ type: 'allow', forSession: true })
      await send(agent, '/usr/bin/nc -vz -w 1 127.0.0.1 9')
      await waitUntil('still offline', () => results().length === 11)
      expect(results().at(-1)?.output).toMatch(/not permitted|permission denied/i)

      const task = 'call run_command ' + JSON.stringify({ command: 'echo child > child.txt' })
      await client.call({ type: 'send', agent, text: 'call spawn_agent ' + JSON.stringify({ task, name: 'writer' }) })
      await waitUntil('child shares grant', () => existsSync(join(dir.path, 'child.txt')) && results().length === 12)
      const other = await launch(false)
      await send(other, 'echo unrelated')
      await waitUntil('separate session asks', () => cards().length === 12)
      await client.call({ type: 'respond', agent: other, request: cards().at(-1)!.id, answer: { type: 'deny' } })
      await waitUntil('separate session denied', () => results().length === 13)
      expect(results().at(-1)?.isError).toBe(true)

      await client.call({ type: 'allowTools', agent, tools: ['*'] })
      await send(agent, 'echo revoked')
      await approve('deny', 13)
      await waitUntil('revocation', () => results().length === 14)
      expect(results().at(-1)?.isError).toBe(true)
    } finally {
      client.close()
      await daemon.close()
      store.close()
      await dir.remove()
    }
  })
})
