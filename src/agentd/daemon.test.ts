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
import { callControl } from '../mcp/server'
import { Store } from './store'
import { WorktreeManager, git } from './worktrees'
import { readFile, realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'

describe('Agentd', () => {
  it('serves the UI protocol: launch, watch, send, respond, stop, quit', async () => {
    const dir = await tempDir('agentd test')
    const path = join(dir.path, 'ui.sock')
    let quits = 0
    const agentd = new Agentd({ adapters: { fake: new FakeAgentAdapter(), codex: undefined }, stamp: 'stamp-1', onQuit: () => quits++, store: Store.open(':memory:') })
    await agentd.listen(path)
    await expect(new Agentd({ adapters: {}, stamp: 'other', onQuit: () => undefined, store: Store.open(':memory:') }).listen(path)).rejects.toThrow('already running')

    const lists: AgentInfo[][] = []
    const entries: Entry[] = []
    const client = await UiClient.connect(path, { agents: (a) => lists.push(a), backlog: () => undefined, entry: (_, e) => entries.push(e), closed: () => undefined })
    expect(await client.call({ type: 'hello' })).toEqual({ stamp: 'stamp-1', kinds: ['fake'] }) // a CLI that isn't installed isn't offered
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

    await client.call({ type: 'stop', agent })
    await client.call({ type: 'quit' }) // allowed with agents running too: the next agentd reattaches them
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

  it('keeps ended agents after a restart, with their history, and resumes them', async () => {
    const dir = await tempDir('agentd resume')
    const store = Store.open(join(dir.path, 'husshuss.db'))
    const adapter = new FakeAgentAdapter() // shared, so the second agentd can resume the first one's fake sessions
    const first = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store })
    await first.listen(join(dir.path, 'one.sock'))
    const entries: Entry[] = []
    const client = await UiClient.connect(join(dir.path, 'one.sock'), { agents: () => undefined, backlog: () => undefined, entry: (_, e) => entries.push(e), closed: () => undefined })
    const { id: lead } = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: dir.path })) as AgentInfo
    const { id: other } = (await client.call({ type: 'launch', kind: 'fake', name: 'other', workingDirectory: dir.path })) as AgentInfo
    await client.call({ type: 'watch', agent: lead })
    await client.call({ type: 'send', agent: lead, text: 'remember apple' })
    await waitUntil('turn', () => entries.some((e) => e.event.type === 'turnFinished'))
    await client.call({ type: 'stop', agent: other })
    client.close()
    await first.close() // lead was still running; with no tmux to find it in, the next agentd counts it as gone

    const second = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store })
    await second.listen(join(dir.path, 'two.sock'))
    await second.reattach()
    let agents: AgentInfo[] = []
    let backlog: Entry[] = []
    const after: Entry[] = []
    const again = await UiClient.connect(join(dir.path, 'two.sock'), { agents: (a) => (agents = a), backlog: (_, b) => (backlog = b), entry: (_, e) => after.push(e), closed: () => undefined })
    await waitUntil('agents', () => agents.length === 2)
    expect(agents.map(({ name, status }) => ({ name, status }))).toEqual([
      { name: 'lead', status: 'done' },
      { name: 'other', status: 'done' },
    ])
    await again.call({ type: 'watch', agent: lead })
    expect(backlog.slice(0, -1)).toEqual(entries) // the history, then why it ended
    expect(backlog.at(-1)).toEqual({ event: { type: 'ended', end: { type: 'stopped' } }, status: 'done' })
    await expect(again.call({ type: 'send', agent: lead, text: 'hi' })).rejects.toMatchObject({ code: 'sessionEnded' })

    expect(await again.call({ type: 'resume', agent: lead })).toMatchObject({ id: lead, status: 'idle' })
    await expect(again.call({ type: 'resume', agent: lead })).rejects.toThrow('already running')
    await waitUntil('idle broadcast', () => agents.find((a) => a.id === lead)?.status === 'idle')
    await again.call({ type: 'send', agent: lead, text: 'recall' })
    await waitUntil('reply', () => after.some((e) => e.event.type === 'turnFinished'))
    expect(after.filter((e) => e.event.type === 'textDelta').map((e) => (e.event as { text: string }).text).join('')).toContain('apple')

    await second.stopAll()
    await second.close()
    again.close()
    store.close()
    await dir.remove()
  })

  it('gives a main agent in a git repository a session branch, and merges it into your checkout', async () => {
    const dir = await tempDir('agentd session')
    const base = await realpath(dir.path)
    const repo = join(base, 'repo')
    await git(base, ['init', '-q', '-b', 'main', repo])
    for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await git(repo, ['config', ...setting])
    await git(repo, ['commit', '-q', '--allow-empty', '-m', 'first'])
    const tokens = new Map<string, string>()
    class TokenFake extends FakeAgentAdapter {
      override launch(config: LaunchConfig): Promise<AgentSession> {
        tokens.set(config.name, config.agentToken)
        return super.launch(config)
      }
    }
    const adapter = new TokenFake()
    const worktrees = new WorktreeManager(join(base, 'trees'))
    const store = Store.open(join(base, 'husshuss.db'))
    const first = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store, worktrees })
    await first.listen(join(base, 'ui.sock'), join(base, 'control.sock'))
    const entries: Entry[] = []
    const client = await UiClient.connect(join(base, 'ui.sock'), { agents: () => undefined, backlog: () => undefined, entry: (_, e) => entries.push(e), closed: () => undefined })

    const lead = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: repo, readOnly: true })) as AgentInfo
    expect(lead.sessionBranch).toMatch(/^husshuss\/session-[0-9a-f]{8}$/)
    expect(lead.workingDirectory).toBe(join(base, 'trees', 'repo', lead.sessionBranch!.slice('husshuss/'.length)))
    // The main agent only reads.
    await client.call({ type: 'watch', agent: lead.id })
    await client.call({ type: 'send', agent: lead.id, text: 'tool' })
    await waitUntil('tool result', () => entries.some((e) => e.event.type === 'toolCallFinished'))
    expect(entries.find((e) => e.event.type === 'toolCallFinished')?.event).toMatchObject({ result: { isError: true, output: 'This agent is read-only.' } })

    // A sub-agent writes in the session's worktree; your checkout doesn't change until the merge.
    const spawned = await callControl(join(base, 'control.sock'), { token: tokens.get('lead')!, tool: 'spawn_agent', args: { task: 'tool', name: 'writer' } })
    const writer = /agent_id ([\w-]+)/.exec(spawned.text)![1]!
    await waitUntil('note written', () => existsSync(join(lead.workingDirectory, 'note.txt')))
    expect(existsSync(join(repo, 'note.txt'))).toBe(false)
    await expect(client.call({ type: 'mergeSession', agent: writer })).rejects.toThrow('has no session branch')

    // After a restart the session branch is still known.
    client.close()
    await first.stopAll()
    await first.close()
    const second = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store, worktrees })
    await second.listen(join(base, 'ui2.sock'))
    await second.reattach()
    let agents: AgentInfo[] = []
    const again = await UiClient.connect(join(base, 'ui2.sock'), { agents: (a) => (agents = a), backlog: () => undefined, entry: () => undefined, closed: () => undefined })
    await waitUntil('agents', () => agents.length === 2)
    expect(agents.find((a) => a.id === lead.id)).toMatchObject({ sessionBranch: lead.sessionBranch, workingDirectory: lead.workingDirectory })
    expect(agents.find((a) => a.id === writer)?.workingDirectory).toBe(lead.workingDirectory)

    expect(await again.call({ type: 'mergeSession', agent: lead.id })).toBe(
      `Merged 1 commit from ${lead.sessionBranch} into main. Uncommitted work in the session was committed first, with these new files: note.txt`,
    )
    expect(await readFile(join(repo, 'note.txt'), 'utf8')).toBe('hi\n')

    // Outside git there is no session branch: the main agent runs in the folder itself.
    const plain = (await again.call({ type: 'launch', kind: 'fake', name: 'plain', workingDirectory: dir.path, readOnly: true })) as AgentInfo
    expect(plain).toMatchObject({ workingDirectory: dir.path })
    expect(plain.sessionBranch).toBeUndefined()
    await expect(again.call({ type: 'mergeSession', agent: plain.id })).rejects.toMatchObject({ code: 'notSupported' })

    await second.stopAll()
    await second.close()
    again.close()
    store.close()
    await dir.remove()
  })

  it('gives agents spawn_agent, wait_for_agent and list_agents over the control socket', async () => {
    const dir = await tempDir('agentd control')
    const tokens = new Map<string, string>() // agent name → its control token
    class TokenFake extends FakeAgentAdapter {
      override launch(config: LaunchConfig): Promise<AgentSession> {
        tokens.set(config.name, config.agentToken)
        return super.launch(config)
      }
    }
    const agentd = new Agentd({ adapters: { fake: new TokenFake() }, stamp: 's', onQuit: () => undefined, store: Store.open(':memory:') })
    await agentd.listen(join(dir.path, 'ui.sock'), join(dir.path, 'control.sock'))
    const control = (token: string, tool: string, args: Record<string, unknown> = {}) => callControl(join(dir.path, 'control.sock'), { token, tool, args })
    const lists: AgentInfo[][] = []
    const entries: Entry[] = []
    const client = await UiClient.connect(join(dir.path, 'ui.sock'), {
      agents: (a) => lists.push(a),
      backlog: () => undefined,
      entry: (_, e) => entries.push(e),
      closed: () => undefined,
    })
    const lead = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: dir.path })) as AgentInfo
    await client.call({ type: 'watch', agent: lead.id })
    const token = tokens.get('lead')!

    expect(await control('forged', 'list_agents')).toEqual({ text: 'unknown agent token', isError: true })
    expect(await control(token, 'list_agents')).toEqual({ text: 'You have no sub-agents.' })
    expect(await control(token, 'spawn_agent', {})).toMatchObject({ isError: true })
    expect(await control(token, 'no_such_tool')).toMatchObject({ isError: true })

    const spawned = await control(token, 'spawn_agent', { task: 'reply first result', name: 'kid' })
    const kid = /agent_id ([\w-]+)/.exec(spawned.text)![1]!
    expect(lists.at(-1)).toContainEqual(expect.objectContaining({ id: kid, name: 'kid', parent: lead.id }))
    expect(await control(token, 'wait_for_agent', { agent_id: kid })).toEqual({ text: 'first result' })
    expect(await control(token, 'wait_for_agent', { agent_id: kid })).toEqual({ text: 'first result' }) // already finished
    expect(JSON.parse((await control(token, 'list_agents')).text)).toEqual([{ agent_id: kid, name: 'kid', kind: 'fake', status: 'idle', parent_id: lead.id }])
    // Only descendants are reachable: the child can't wait on its parent.
    expect(await control(tokens.get('kid')!, 'wait_for_agent', { agent_id: lead.id })).toMatchObject({ isError: true })

    // Nobody waiting: the result reaches the parent as a message.
    await control(token, 'spawn_agent', { task: 'reply second result' })
    const delivered = (e: Entry) => e.event.type === 'userMessage' && e.event.message.author === 'system' && e.event.message.text.includes('second result')
    await waitUntil('result message to the parent', () => entries.some(delivered))
    expect(tokens.has('lead-2')).toBe(true) // the default name
    expect(await control(token, 'spawn_agent', { task: 'x', agent_type: 'codex' })).toEqual({ text: 'agent_type must be one of: fake', isError: true }) // not installed

    // Mid-turn, results wait for the turn to end, and one picked up by wait_for_agent isn't sent again.
    await client.call({ type: 'send', agent: lead.id, text: 'question' })
    await waitUntil('lead asks', () => lists.at(-1)?.find((a) => a.id === lead.id)?.status === 'waitingInput')
    const spawn = async (task: string) => /agent_id ([\w-]+)/.exec((await control(token, 'spawn_agent', { task })).text)![1]!
    const [alpha, beta] = [await spawn('reply alpha'), await spawn('reply beta')]
    await waitUntil('both finish', () => [alpha, beta].every((id) => lists.at(-1)?.find((a) => a.id === id)?.status === 'idle'))
    expect(await control(token, 'wait_for_agent', { agent_id: alpha })).toEqual({ text: 'alpha' })
    expect(entries.some((e) => e.event.type === 'userMessage' && e.event.message.text.includes('beta'))).toBe(false)
    const question = [...entries].reverse().find((e) => e.event.type === 'request')!.event as { request: UserRequest }
    await client.call({ type: 'respond', agent: lead.id, request: question.request.id, answer: { type: 'answers', answers: ['red'] } })
    const system = (e: Entry) => e.event.type === 'userMessage' && e.event.message.author === 'system' && e.event.message.text.includes('beta')
    await waitUntil('held result after the turn', () => entries.some(system))
    expect(entries.some((e) => e.event.type === 'userMessage' && e.event.message.text.includes('alpha'))).toBe(false)

    await agentd.stopAll()
    await agentd.close()
    client.close()
    await dir.remove()
  })
})
