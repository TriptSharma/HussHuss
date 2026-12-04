import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeAgentAdapter } from '../core/agent/fake'
import type { AgentSession, LaunchConfig, UserRequest } from '../core/agent/interface'
import { TmuxServer } from '../core/tmux/server'
import { Tmux, locateTmux } from '../core/tmux/tmux'
import { UiClient } from '../core/ui-client'
import type { AgentInfo, Entry } from '../core/ui-protocol'
import { tempDir, waitUntil } from '../test/helpers'
import { Agentd } from './daemon'
import { Store } from './store'

describe('Agentd', () => {
  it('serves the UI protocol: launch, watch, send, respond, stop, quit', async () => {
    const dir = await tempDir('agentd test')
    const path = join(dir.path, 'ui.sock')
    let quits = 0
    const agentd = new Agentd({ adapters: { fake: new FakeAgentAdapter() }, stamp: 'stamp-1', onQuit: () => quits++, store: Store.open(':memory:') })
    await agentd.listen(path)
    await expect(new Agentd({ adapters: {}, stamp: 'other', onQuit: () => undefined, store: Store.open(':memory:') }).listen(path)).rejects.toThrow('already running')

    const lists: AgentInfo[][] = []
    const entries: Entry[] = []
    const client = await UiClient.connect(path, { agents: (a) => lists.push(a), backlog: () => undefined, entry: (_, e) => entries.push(e), closed: () => undefined })
    expect(await client.call({ type: 'hello' })).toEqual({ stamp: 'stamp-1' })
    await expect(client.call({ type: 'launch', kind: 'codex', name: 'x', workingDirectory: dir.path })).rejects.toMatchObject({ code: 'launchFailed' })

    const { id: agent } = (await client.call({ type: 'launch', kind: 'fake', name: 'worker', workingDirectory: dir.path })) as AgentInfo
    await client.call({ type: 'watch', agent })
    await client.call({ type: 'send', agent, text: 'permission' })
    await waitUntil('request', () => entries.some((e) => e.event.type === 'request'))
    expect(lists.at(-1)?.[0]).toMatchObject({ id: agent, name: 'worker', status: 'waitingPermission' })

    const { request } = entries.find((e) => e.event.type === 'request')!.event as { request: UserRequest }
    await client.call({ type: 'respond', agent, request: request.id, answer: { type: 'allow' } })
    await expect(client.call({ type: 'respond', agent, request: request.id, answer: { type: 'allow' } })).rejects.toMatchObject({ code: 'unknownRequest' })
    await waitUntil('turn finished', () => entries.some((e) => e.event.type === 'turnFinished'))
    expect(entries.find((e) => e.event.type === 'requestResolved')?.answer).toEqual({ type: 'allow' })
    await waitUntil('idle broadcast', () => lists.at(-1)?.[0]?.status === 'idle')

    // A second client sees the whole history on watch.
    let backlog: Entry[] = []
    const late = await UiClient.connect(path, { agents: () => undefined, backlog: (_, b) => (backlog = b), entry: () => undefined, closed: () => undefined })
    await late.call({ type: 'watch', agent })
    expect(backlog).toEqual(entries)

    await expect(client.call({ type: 'quit' })).rejects.toThrow('still running')
    await client.call({ type: 'stop', agent })
    await client.call({ type: 'quit' })
    await waitUntil('quit', () => quits === 1)

    await agentd.close() // with clients still connected
    client.close()
    late.close()
    await dir.remove()
  })

  it.skipIf(!locateTmux())('streams an agent window to the raw terminal', async () => {
    const dir = await tempDir('agentd terminal')
    const tmux = new TmuxServer(new Tmux(resolve(__dirname, '../../config/tmux.conf'), `husshuss-test-${randomUUID().slice(0, 8)}`))
    // A fake agent that also has a tmux window, as the real adapters do.
    class WindowedFake extends FakeAgentAdapter {
      override async launch(config: LaunchConfig): Promise<AgentSession> {
        await tmux.createWindow({ agentID: config.agentID, name: config.name, command: ['/bin/cat'], directory: config.workingDirectory })
        return super.launch(config)
      }
    }
    const agentd = new Agentd({ adapters: { fake: new WindowedFake(), 'claude-code': new FakeAgentAdapter() }, stamp: 'stamp', onQuit: () => undefined, store: Store.open(':memory:'), tmux })
    await agentd.listen(join(dir.path, 'ui.sock'))
    let screen = ''
    const client = await UiClient.connect(join(dir.path, 'ui.sock'), {
      agents: () => undefined,
      backlog: () => undefined,
      entry: () => undefined,
      terminal: (_, data) => (screen += Buffer.from(data, 'base64').toString()),
      closed: () => undefined,
    })

    const plain = (await client.call({ type: 'launch', kind: 'claude-code', name: 'plain', workingDirectory: dir.path })) as AgentInfo
    expect(plain.attachCommand).toBeUndefined()
    await expect(client.call({ type: 'openTerminal', agent: plain.id, cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'notSupported' })

    const { id: agent, attachCommand } = (await client.call({ type: 'launch', kind: 'fake', name: 'boxed', workingDirectory: dir.path })) as AgentInfo
    expect(attachCommand).toMatch(/ -L husshuss-test-\w+ attach -t agents:@\d+$/)
    await client.call({ type: 'openTerminal', agent, cols: 80, rows: 24 })
    expect(screen).toContain('\x1b[2J') // the snapshot clears the screen first
    await client.call({ type: 'terminalInput', agent, data: 'ping\r' })
    await waitUntil('echo', () => screen.includes('ping'))
    await client.call({ type: 'resizeTerminal', agent, cols: 70, rows: 20 })
    await client.call({ type: 'closeTerminal', agent })
    await waitUntil('view session gone', async () => (await tmux.tmux.run(['list-sessions', '-F', '#S'])) === 'agents\n')

    await agentd.stopAll()
    await agentd.close()
    client.close()
    await tmux.kill()
    await dir.remove()
  })
})
