import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeAgentAdapter } from '../core/agent/fake'
import type { AgentSession, LaunchConfig, SessionRef, UserRequest } from '../core/agent/interface'
import { TmuxServer } from '../core/tmux/server'
import { Tmux, locateTmux } from '../core/tmux/tmux'
import { UiClient } from '../core/ui-client'
import type { AgentFiles, AgentInfo, Entry, SessionHistory } from '../core/ui-protocol'
import { tempDir, testSocket, waitUntil } from '../test/helpers'
import { Agentd } from './daemon'
import { callControl } from '../mcp/server'
import { Store } from './store'
import { TempDisk } from './temp-disk'
import { WorktreeManager, git } from './worktrees'
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

// Queue-focused tests exercise the non-steering adapter (Codex behavior).
const queuedCapabilities = ['forkAtAnyMessage', 'planApproval', 'builtInQuestions', 'interrupt'] as const

describe('Agentd', () => {
  it('serves the UI protocol: launch, watch, send, respond, stop, quit', async () => {
    const dir = await tempDir('agentd test')
    const path = join(dir.path, 'ui.sock')
    let quits = 0
    const agentd = new Agentd({ adapters: { fake: new FakeAgentAdapter(queuedCapabilities), codex: undefined }, stamp: 'stamp-1', onQuit: () => quits++, store: Store.open(':memory:') })
    await agentd.listen(path)
    await expect(new Agentd({ adapters: {}, stamp: 'other', onQuit: () => undefined, store: Store.open(':memory:') }).listen(path)).rejects.toThrow('already running')

    const lists: AgentInfo[][] = []
    const entries: Entry[] = []
    const client = await UiClient.connect(path, { agents: (a) => lists.push(a), backlog: () => undefined, entry: (_, e) => entries.push(e), closed: () => undefined })
    expect(await client.call({ type: 'hello' })).toEqual({ stamp: 'stamp-1', kinds: ['fake'], labels: { fake: 'Fake' }, runnerProtocol: 1, running: 0 }) // a CLI that isn't installed isn't offered
    await expect(client.call({ type: 'launch', kind: 'codex', name: 'x', workingDirectory: dir.path })).rejects.toMatchObject({ code: 'launchFailed' })

    const { id: agent } = (await client.call({ type: 'launch', kind: 'fake', name: 'worker', workingDirectory: dir.path })) as AgentInfo
    await client.call({ type: 'watch', agent })
    await client.call({ type: 'send', agent, text: 'permission' })
    await waitUntil('request', () => entries.some((e) => e.event.type === 'request'))
    expect(lists.at(-1)?.[0]).toMatchObject({ id: agent, name: 'worker', status: 'waitingPermission' })

    const { request } = entries.find((e) => e.event.type === 'request')!.event as { request: UserRequest }
    // The agent list carries the open request, for the status bar and the Needs you inbox (T38).
    expect(lists.at(-1)?.[0]?.requests).toEqual([{ request, since: expect.any(Number) }])
    await client.call({ type: 'respond', agent, request: request.id, answer: { type: 'allow' } })
    await expect(client.call({ type: 'respond', agent, request: request.id, answer: { type: 'allow' } })).rejects.toMatchObject({ code: 'unknownRequest' })
    await waitUntil('turn finished', () => entries.some((e) => e.event.type === 'turnFinished'))
    expect(entries.find((e) => e.event.type === 'requestResolved')?.answer).toEqual({ type: 'allow' })
    await waitUntil('idle broadcast', () => lists.at(-1)?.[0]?.status === 'idle')
    expect(lists.at(-1)?.[0]?.requests).toBeUndefined()

    // A second client sees the whole history on watch.
    let backlog: Entry[] = []
    const late = await UiClient.connect(path, { agents: () => undefined, backlog: (_, b) => (backlog = b), entry: () => undefined, closed: () => undefined })
    await late.call({ type: 'watch', agent })
    expect(backlog).toEqual(entries)

    // A message sent mid-turn shows as queued until the agent reads it.
    await client.call({ type: 'send', agent, text: 'slow' })
    await waitUntil('working', () => lists.at(-1)?.[0]?.status === 'running')
    await client.call({ type: 'send', agent, text: 'reply later' })
    expect(lists.at(-1)?.[0]?.queued).toEqual(['reply later'])
    await waitUntil('read', () => entries.some((e) => e.event.type === 'userMessage' && e.event.message.text === 'reply later'))
    await waitUntil('unqueued', () => lists.at(-1)?.[0]?.queued === undefined)

    // A tool allowed for the session (T60): its open request is answered, and later ones never wait for you.
    await client.call({ type: 'send', agent, text: 'permission' })
    await waitUntil('asked again', () => lists.at(-1)?.[0]?.status === 'waitingPermission')
    const asked = lists.at(-1)![0]!.requests![0]!.request.kind as { tool: string }
    await client.call({ type: 'allowTools', agent, tools: [asked.tool] })
    await waitUntil('allowed', () => lists.at(-1)?.[0]?.status === 'idle')
    expect(lists.at(-1)?.[0]?.allowed).toEqual([asked.tool])
    const before = entries.length
    await client.call({ type: 'send', agent, text: 'permission' })
    await waitUntil('done without asking', () => entries.slice(before).some((e) => e.event.type === 'turnFinished'))
    expect(entries.slice(before).map((e) => e.status)).not.toContain('waitingPermission')
    expect(entries.slice(before).find((e) => e.event.type === 'requestResolved')?.answer).toEqual({ type: 'allow', forSession: true })
    await client.call({ type: 'allowTools', agent, tools: [] })
    await waitUntil('asks again', () => lists.at(-1)?.[0]?.allowed === undefined)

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
    const tmux = new TmuxServer(new Tmux(resolve(__dirname, '../../config/tmux.conf'), testSocket()))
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
    expect(attachCommand).toMatch(/ -[LS] \S*husshuss-test-\w+ new-session -t agents \\; set destroy-unattached on \\; select-window -t @\d+$/)
    await client.call({ type: 'openTerminal', agent, cols: 80, rows: 24 })
    expect(screen).toContain('\x1b[2J') // the snapshot clears the screen first
    await client.call({ type: 'terminalInput', agent, data: 'ping\r' })
    await waitUntil('echo', () => screen.includes('ping'))
    await client.call({ type: 'resizeTerminal', agent, cols: 70, rows: 20 })
    await client.call({ type: 'closeTerminal', agent })
    await waitUntil('view session gone', async () => (await tmux.tmux.run(['list-sessions', '-F', '#S'])) === 'agents\n')

    // Two terminals attached with the copied commands each keep their own agent while the other switches (T45).
    const other = (await client.call({ type: 'launch', kind: 'fake', name: 'other', workingDirectory: dir.path })) as AgentInfo
    const terminals = new Tmux('/dev/null', testSocket('terminals-'))
    for (const [name, command] of [['a', attachCommand!], ['b', other.attachCommand!]]) await terminals.run(['new-session', '-d', '-s', name!, '-x', '80', '-y', '24', `unset TMUX; ${command}`])
    const showing = async (terminal: string) => {
      const tty = (await terminals.run(['display', '-p', '-t', terminal, '#{pane_tty}'])).trim()
      const clients = await tmux.tmux.run(['list-clients', '-F', '#{client_tty} #{window_id}'])
      return clients.split('\n').find((line) => line.startsWith(`${tty} `))?.split(' ')[1]
    }
    const [windowA, windowB] = [attachCommand!, other.attachCommand!].map((command) => command.split(' ').at(-1))
    await waitUntil('both attached', async () => (await showing('a')) === windowA && (await showing('b')) === windowB)
    await terminals.run(['send-keys', '-t', 'a', 'C-b', 'n']) // terminal a goes to the next window
    await waitUntil('a switched', async () => (await showing('a')) !== windowA)
    expect(await showing('b')).toBe(windowB)
    for (const terminal of ['a', 'b']) await terminals.run(['send-keys', '-t', terminal, 'C-b', 'd'])
    // Detached: their sessions are gone, and so is the terminals' own server, its last session ended.
    await waitUntil('attach sessions gone', async () => (await tmux.tmux.run(['list-sessions', '-F', '#S'])) === 'agents\n')

    await agentd.stopAll()
    await agentd.close()
    client.close()
    await tmux.kill()
    await dir.remove()
  })

  it('keeps ended agents after a restart, with their history and titles, and resumes them', async () => {
    const dir = await tempDir('agentd resume')
    const store = Store.open(join(dir.path, 'husshuss.db'))
    const adapter = new FakeAgentAdapter() // shared, so the second agentd can resume the first one's fake sessions
    const first = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store })
    await first.listen(join(dir.path, 'one.sock'))
    const entries: Entry[] = []
    let live: AgentInfo[] = []
    const client = await UiClient.connect(join(dir.path, 'one.sock'), { agents: (a) => (live = a), backlog: () => undefined, entry: (_, e) => entries.push(e), closed: () => undefined })
    const { id: lead } = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: dir.path })) as AgentInfo
    const { id: other } = (await client.call({ type: 'launch', kind: 'fake', name: 'other', workingDirectory: dir.path })) as AgentInfo
    await client.call({ type: 'watch', agent: lead })
    await client.call({ type: 'send', agent: lead, text: 'remember apple\nand nothing else' })
    await waitUntil('turn', () => entries.some((e) => e.event.type === 'turnFinished'))
    // A main chat is named from the first line of your first message (T58).
    await waitUntil('title', () => live.find((a) => a.id === lead)?.title === 'remember apple')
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
    expect(agents.map(({ name, title, status }) => ({ name, title, status }))).toEqual([
      { name: 'lead', title: 'remember apple', status: 'done' },
      { name: 'other', title: undefined, status: 'done' },
    ])
    await again.call({ type: 'watch', agent: lead })
    expect(backlog.slice(0, -1)).toEqual(entries) // the history, then why it ended
    expect(backlog.at(-1)).toEqual({ event: { type: 'ended', end: { type: 'stopped' } }, status: 'done', at: expect.any(Number) })
    // Your message resumes it first.
    await again.call({ type: 'send', agent: lead, text: 'recall' })
    await waitUntil('reply', () => after.some((e) => e.event.type === 'turnFinished'))
    expect(after.filter((e) => e.event.type === 'textDelta').map((e) => (e.event as { text: string }).text).join('')).toContain('apple')

    await second.stopAll()
    await second.close()
    again.close()
    store.close()
    await dir.remove()
  })

  it('resuming a chat after a restart brings back the sub-agents it cut off, and tells it (T52)', async () => {
    const dir = await tempDir('agentd t52')
    const store = Store.open(join(dir.path, 'husshuss.db'))
    const tokens = new Map<string, string>()
    let socket = join(dir.path, 'c1.sock')
    const control = (who: string, tool: string, args: Record<string, unknown>) => callControl(socket, { token: tokens.get(who)!, tool, args })
    class TokenFake extends FakeAgentAdapter {
      override launch(config: LaunchConfig): Promise<AgentSession> {
        tokens.set(config.name, config.agentToken)
        return super.launch(config)
      }
      override resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession> {
        if (config.name === 'broken') throw new Error('its session is gone')
        tokens.set(config.name, config.agentToken)
        return super.resume(session, config)
      }
    }
    // Shared, so the second agentd can resume the first one's sessions. A call cut off by the restart never returns, as from a process that died with it.
    const adapter = new TokenFake(queuedCapabilities, (token, tool, args) => callControl(socket, { token, tool, args }).catch(() => new Promise<never>(() => undefined)))
    const first = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store })
    await first.listen(join(dir.path, 'one.sock'), socket)
    let agents: AgentInfo[] = []
    const client = await UiClient.connect(join(dir.path, 'one.sock'), { agents: (a) => (agents = a), backlog: () => undefined, entry: () => undefined, closed: () => undefined })
    const { id: lead } = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: dir.path, readOnly: true })) as AgentInfo
    const spawn = async (who: string, name: string, task: string) => /agent_id ([\w-]+)/.exec((await control(who, 'spawn_agent', { task, name, writes: false })).text)![1]!
    const status = (id: string) => agents.find((a) => a.id === id)?.status
    // finished: done its turn. busy: mid-turn, waiting for its own sub-agent deep, which waits on a question. asker: waits on a permission card.
    // broken: waits on a question, and won't resume.
    const finished = await spawn('lead', 'finished', 'reply ok')
    expect((await control('lead', 'wait_for_agent', { agent_id: finished })).text).toBe('ok')
    const busy = await spawn('lead', 'busy', 'reply ready')
    await control('lead', 'wait_for_agent', { agent_id: busy })
    const deep = await spawn('busy', 'deep', 'question')
    await control('lead', 'send_to_agent', { agent_id: busy, message: `call wait_for_agent {"agent_id":"${deep}"}` })
    const asker = await spawn('lead', 'asker', 'permission')
    const broken = await spawn('lead', 'broken', 'question')
    await waitUntil('mid-turn', () => status(busy) === 'running' && status(deep) === 'waitingInput' && status(asker) === 'waitingPermission' && status(broken) === 'waitingInput')
    // The lead is mid-turn, waiting for asker, when late finishes: late's result is held for it.
    await client.call({ type: 'send', agent: lead, text: `call wait_for_agent {"agent_id":"${asker}"}` })
    await waitUntil('lead mid-turn', () => store.entries(lead).at(-1)?.event.type === 'toolCallStarted')
    const late = await spawn('lead', 'late', 'reply late')
    await waitUntil('late held for the lead', () => store.agents().find((a) => a.id === lead)!.unread.length > 0)
    client.close()
    await first.close() // with no tmux to find them in, the next agentd counts them all as gone

    socket = join(dir.path, 'c2.sock')
    const second = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store })
    await second.listen(join(dir.path, 'two.sock'), socket)
    await second.reattach()
    agents = []
    const again = await UiClient.connect(join(dir.path, 'two.sock'), { agents: (a) => (agents = a), backlog: () => undefined, entry: () => undefined, closed: () => undefined })
    await waitUntil('agents', () => agents.length === 7)
    expect(agents.map((a) => `${a.name} ${a.status}`)).toEqual(['lead done', 'finished done', 'busy done', 'deep done', 'asker done', 'broken done', 'late done'])

    const told = (id: string) => store.entries(id).flatMap((e) => (e.event.type === 'userMessage' && e.event.message.author === 'system' ? [e.event.message.text] : []))
    const before = told(lead).length // a sub-agent that finished before the lead waited for it was also sent to it as a message
    await again.call({ type: 'send', agent: lead, text: 'hello again' })
    await waitUntil('brought back', () => [busy, deep, asker].every((id) => status(id) !== 'done'))
    expect([status(finished), status(broken), status(late)]).toEqual(['done', 'done', 'done'])
    const continueText = 'HussHuss restarted and stopped you before you finished your turn. Continue your task from where you left off: your conversation so far is above.'
    await waitUntil('lead told', () => told(lead).length > before)
    // Then the results held for it: late's from before, and any that came in while the others were brought back.
    const note = told(lead)[before]!
    const fixed =
      `A restart stopped these sub-agents of yours before they finished, so HussHuss resumed them and told them to continue: busy (agent_id ${busy}), asker (agent_id ${asker}). Their results come to you as before: wait for them with wait_for_agent.\n\n` +
        `These were cut off too, but couldn't be resumed: broken (agent_id ${broken}): its session is gone.\n\n` +
        `These had finished before the restart: finished (agent_id ${finished}), late (agent_id ${late}). Their results reached you then, or are below.\n\n` +
        `Sub-agent "late" (agent_id ${late}) finished:\n\nlate`
    expect(note.slice(0, fixed.length)).toBe(fixed)
    expect(told(busy).at(-1)).toBe(
      `${continueText}\n\nA restart stopped these sub-agents of yours before they finished, so HussHuss resumed them and told them to continue: deep (agent_id ${deep}). Their results come to you as before: wait for them with wait_for_agent.`,
    )
    expect(told(deep).at(-1)).toBe(continueText)
    expect(told(asker).at(-1)).toBe(continueText)
    // The lead sees how each ended one ended.
    const listed = JSON.parse((await control('lead', 'list_agents', {})).text) as { name: string; ended?: string }[]
    expect(listed.map((a) => `${a.name} ${a.ended ?? '-'}`)).toEqual(['finished finished', 'busy -', 'deep -', 'asker -', 'broken cut off', 'late finished'])
    expect(JSON.parse((await control('lead', 'get_agent_status', { agent_id: broken })).text)).toMatchObject({ status: 'done', ended: 'cut off' })

    await second.stopAll()
    await second.close()
    again.close()
    store.close()
    await dir.remove()
  })

  it('forks a chat at one of its messages, or before one of yours with it edited (T30, T31)', async () => {
    const dir = await tempDir('agentd fork')
    const store = Store.open(join(dir.path, 'husshuss.db'))
    const agentd = new Agentd({ adapters: { fake: new FakeAgentAdapter() }, stamp: 's', onQuit: () => undefined, store })
    await agentd.listen(join(dir.path, 'ui.sock'))
    const entries = new Map<string, Entry[]>()
    let backlog: Entry[] = []
    const client = await UiClient.connect(join(dir.path, 'ui.sock'), {
      agents: () => undefined,
      backlog: (_, b) => (backlog = b),
      entry: (agent, e) => entries.set(agent, [...(entries.get(agent) ?? []), e]),
      closed: () => undefined,
    })
    const turns = (agent: string) => (entries.get(agent) ?? []).filter((e) => e.event.type === 'turnFinished').length
    const { id: lead } = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: dir.path })) as AgentInfo
    await client.call({ type: 'watch', agent: lead })
    await client.call({ type: 'send', agent: lead, text: 'remember apple' })
    await waitUntil('first turn', () => turns(lead) === 1)
    await client.call({ type: 'send', agent: lead, text: 'remember pear' })
    await waitUntil('second turn', () => turns(lead) === 2)
    const history = entries.get(lead)!
    const firstTurn = history.slice(0, history.findIndex((e) => e.event.type === 'turnFinished') + 1)
    const message = (firstTurn.find((e) => e.event.type === 'messageStarted')!.event as { id: string }).id

    await expect(client.call({ type: 'fork', agent: lead, message: 'nope' })).rejects.toMatchObject({ code: 'unknownMessage' })
    const fork = (await client.call({ type: 'fork', agent: lead, message })) as AgentInfo
    expect(fork).toMatchObject({ name: 'lead (fork)', kind: 'fake', status: 'idle', workingDirectory: dir.path })
    expect(fork.id).not.toBe(lead)
    await client.call({ type: 'watch', agent: fork.id })
    // Cut after the message, its turn closed: the model call's usage after it stays out, and the close gets the cut's time.
    const cutAt = firstTurn.findIndex((e) => e.event.type === 'messageFinished')
    const cutTurn = [...firstTurn.slice(0, cutAt + 1), { ...firstTurn.at(-1)!, at: firstTurn[cutAt]!.at }]
    expect(backlog).toEqual(cutTurn)
    await client.call({ type: 'send', agent: fork.id, text: 'recall' })
    await waitUntil('fork reply', () => turns(fork.id) === 1)
    const reply = entries.get(fork.id)!.filter((e) => e.event.type === 'textDelta').map((e) => (e.event as { text: string }).text).join('')
    expect(reply).toContain('apple')
    expect(reply).not.toContain('pear')
    expect(turns(lead)).toBe(2) // the original is untouched

    // Editing your second message (T31): forked at the reply before it, with the edited text sent. Read from the
    // store, since the edited message goes out before anyone watches the new chat.
    const finished = (agent: string) => store.entries(agent).filter((e) => e.event.type === 'turnFinished').length
    const recall = async (agent: string) => {
      const before = finished(agent)
      await client.call({ type: 'send', agent, text: 'recall' })
      await waitUntil('recall', () => finished(agent) === before + 1)
      const all = store.entries(agent)
      return all.slice(all.findLastIndex((e) => e.event.type === 'userMessage')).filter((e) => e.event.type === 'textDelta').map((e) => (e.event as { text: string }).text).join('')
    }
    const edited = (await client.call({ type: 'fork', agent: lead, message, text: 'remember plum' })) as AgentInfo
    await waitUntil('edited message answered', () => finished(edited.id) === 2)
    const editedHistory = store.entries(edited.id)
    expect(editedHistory.slice(0, cutTurn.length)).toEqual(cutTurn)
    expect(editedHistory[cutTurn.length]!.event).toEqual({ type: 'userMessage', message: { text: 'remember plum', author: 'user' } })
    const words = await recall(edited.id)
    expect(words).toContain('apple')
    expect(words).toContain('plum')
    expect(words).not.toContain('pear')
    // Editing your first message: an empty chat, sent the edited text.
    await expect(client.call({ type: 'fork', agent: lead })).rejects.toThrow('Give a message to fork at, or the text to start with')
    const fresh = (await client.call({ type: 'fork', agent: lead, text: 'remember kiwi' })) as AgentInfo
    await waitUntil('first message answered', () => finished(fresh.id) === 1)
    expect(store.entries(fresh.id)[0]!.event).toEqual({ type: 'userMessage', message: { text: 'remember kiwi', author: 'user' } })
    const fresher = await recall(fresh.id)
    expect(fresher).toContain('kiwi')
    expect(fresher).not.toContain('apple')

    await agentd.stopAll()
    await agentd.close()
    client.close()
    const db = new DatabaseSync(join(dir.path, 'husshuss.db'))
    const row = db.prepare('SELECT f.forked_at_message_id AS at, o.agent_id AS original FROM conversation f JOIN conversation o ON o.id = f.forked_from_conversation_id WHERE f.agent_id = ?').get(fork.id)
    expect(row).toEqual({ at: message, original: lead })
    expect(db.prepare('SELECT forked_at_message_id AS at FROM conversation WHERE agent_id = ?').get(fresh.id)).toEqual({ at: null })
    db.close()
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
    const notes = new Map<string, string | undefined>() // agent name → its instructions
    class TokenFake extends FakeAgentAdapter {
      override launch(config: LaunchConfig): Promise<AgentSession> {
        tokens.set(config.name, config.agentToken)
        notes.set(config.name, config.instructions)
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

    // A writing sub-agent gets its own branch and worktree; your checkout and the session's don't change.
    const control = (who: string, tool: string, args: Record<string, unknown>) => callControl(join(base, 'control.sock'), { token: tokens.get(who)!, tool, args })
    const spawned = await control('lead', 'spawn_agent', { task: 'tool', name: 'writer' })
    const writer = /agent_id ([\w-]+)/.exec(spawned.text)![1]!
    const writerBranch = `husshuss/writer-${writer.replaceAll('-', '').slice(0, 8)}`
    const sessionHead = await git(repo, ['log', '-1', '--format=%h %s'])
    expect(spawned.text).toContain(`It works on its own branch, ${writerBranch}, in ${join(base, 'trees', 'repo', writerBranch.slice('husshuss/'.length))}. It starts from your last commit, ${sessionHead}. Its result`)
    const writerDir = join(base, 'trees', 'repo', writerBranch.slice('husshuss/'.length))
    await waitUntil('note written', () => existsSync(join(writerDir, 'note.txt')))
    expect(existsSync(join(lead.workingDirectory, 'note.txt'))).toBe(false)
    expect(existsSync(join(repo, 'note.txt'))).toBe(false)
    await expect(client.call({ type: 'mergeSession', agent: writer })).rejects.toThrow('has no session branch')

    // Its own writing sub-agent branches from the writer's last commit: nothing is committed for it,
    // so the writer's uncommitted note stays out, and the writer is told.
    const nested = await control('writer', 'spawn_agent', { task: 'reply ok', name: 'nested' })
    const nestedDir = join(base, 'trees', 'repo', `nested-${/agent_id ([\w-]+)/.exec(nested.text)![1]!.replaceAll('-', '').slice(0, 8)}`)
    expect(nested.text).toContain(`It starts from your last commit, ${sessionHead}. Your 1 uncommitted file isn't in its branch.`)
    expect(existsSync(join(nestedDir, 'note.txt'))).toBe(false)
    expect(await git(writerDir, ['log', '-1', '--format=%h %s'])).toBe(sessionHead)
    expect(await git(writerDir, ['status', '--porcelain'])).toBe('?? note.txt')

    // A sub-agent with writes: false runs read-only in its parent's folder.
    const reader = await control('lead', 'spawn_agent', { task: 'tool', name: 'reader', writes: false })
    // Only a writer on its own branch is told to hand in a report.
    expect(notes.get('lead')).toContain('You are the main agent in HussHuss, a coordinator.')
    // A main agent that writes leads instead: it does small work itself (T62).
    await client.call({ type: 'launch', kind: 'fake', name: 'doer', workingDirectory: repo, readOnly: false })
    expect(notes.get('doer')).toContain('Do small or quick work yourself')
    expect(notes.get('doer')).not.toContain('a coordinator')
    expect(notes.get('writer')).toContain('submit_work')
    expect(notes.get('reader')).toContain('read-only sub-agent')
    // Ponytail's ruleset goes to the agents that write, not to the read-only ones.
    expect(notes.get('writer')).toContain('Ponytail, lazy senior dev mode')
    expect(notes.get('reader')).not.toContain('Ponytail')
    expect(reader.text).toContain('It is read-only.')
    // A writer it starts still gets its own worktree, not the folder the reader shares with the lead.
    const delegate = await control('reader', 'spawn_agent', { task: 'reply ok', name: 'delegate' })
    expect(delegate.text).toMatch(/It works on its own branch, husshuss\/delegate-/)
    const listed = JSON.parse((await control('lead', 'list_agents', {})).text) as { name: string; writes: boolean; branch?: string }[]
    expect(listed.map(({ name, writes, branch }) => ({ name, writes, branch }))).toEqual([
      { name: 'writer', writes: true, branch: writerBranch },
      { name: 'nested', writes: true, branch: expect.stringMatching(/^husshuss\/nested-/) },
      { name: 'reader', writes: false, branch: undefined },
      { name: 'delegate', writes: true, branch: expect.stringMatching(/^husshuss\/delegate-/) },
    ])
    await waitUntil('reader refused', () => entries.filter((e) => e.event.type === 'toolCallFinished').length >= 1)

    // After a restart the session branch and the writer's worktree are still known.
    client.close()
    await first.stopAll()
    await first.close()
    const second = new Agentd({ adapters: { fake: adapter }, stamp: 's', onQuit: () => undefined, store, worktrees })
    await second.listen(join(base, 'ui2.sock'))
    await second.reattach()
    let agents: AgentInfo[] = []
    const again = await UiClient.connect(join(base, 'ui2.sock'), { agents: (a) => (agents = a), backlog: () => undefined, entry: () => undefined, closed: () => undefined })
    await waitUntil('agents', () => agents.length === 6) // with the doer (T62)
    expect(agents.find((a) => a.id === lead.id)).toMatchObject({ sessionBranch: lead.sessionBranch, workingDirectory: lead.workingDirectory })
    expect(agents.find((a) => a.id === writer)?.workingDirectory).toBe(writerDir)
    expect(agents.find((a) => a.name === 'reader')?.workingDirectory).toBe(lead.workingDirectory)

    // Work that reached the session's worktree is what Merge session branch brings to your checkout.
    await writeFile(join(lead.workingDirectory, 'merged.txt'), 'merged\n')
    expect(await again.call({ type: 'mergeSession', agent: lead.id })).toBe(
      `Merged 1 commit from ${lead.sessionBranch} into main. Uncommitted work in the session was committed first, with these new files: merged.txt`,
    )
    expect(await readFile(join(repo, 'merged.txt'), 'utf8')).toBe('merged\n')
    expect(existsSync(join(repo, 'note.txt'))).toBe(false) // the writer's branch isn't merged: that's merge_agent (T27)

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

  it('runs several chats in one project, each on its own session branch, and merging one leaves the others alone (T68)', async () => {
    const dir = await tempDir('agentd chats')
    const base = await realpath(dir.path)
    const repo = join(base, 'repo')
    await git(base, ['init', '-q', '-b', 'main', repo])
    for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await git(repo, ['config', ...setting])
    await git(repo, ['commit', '-q', '--allow-empty', '-m', 'first'])
    const store = Store.open(':memory:')
    const agentd = new Agentd({ adapters: { fake: new FakeAgentAdapter() }, stamp: 's', onQuit: () => undefined, store, worktrees: new WorktreeManager(join(base, 'trees')) })
    await agentd.listen(join(base, 'ui.sock'))
    let agents: AgentInfo[] = []
    const replies = new Map<string, string[]>()
    const client = await UiClient.connect(join(base, 'ui.sock'), {
      agents: (a) => (agents = a),
      backlog: () => undefined,
      entry: (agent, e) => e.event.type === 'textDelta' && replies.set(agent, [...(replies.get(agent) ?? []), e.event.text]),
      closed: () => undefined,
    })

    // Three chats in the same folder, started at once: three session branches and worktrees.
    const launch = () => client.call({ type: 'launch', kind: 'fake', name: 'repo', workingDirectory: repo, readOnly: false }) as Promise<AgentInfo>
    const chats = await Promise.all([launch(), launch(), launch()])
    expect(new Set(chats.map((c) => c.sessionBranch)).size).toBe(3)
    expect(new Set(chats.map((c) => c.workingDirectory)).size).toBe(3)
    for (const chat of chats) {
      expect(chat.sessionBranch).toMatch(/^husshuss\/session-[0-9a-f]{8}$/)
      expect(await git(chat.workingDirectory, ['branch', '--show-current'])).toBe(chat.sessionBranch)
    }
    await waitUntil('listed', () => chats.every((c) => agents.some((a) => a.id === c.id && a.project === repo && !a.parent)))

    // Each runs on its own: a message to one is answered by that one only.
    for (const [i, chat] of chats.entries()) {
      await client.call({ type: 'watch', agent: chat.id })
      await client.call({ type: 'send', agent: chat.id, text: `reply chat ${i}` })
    }
    await waitUntil('answered', () => chats.every((c, i) => replies.get(c.id)?.join('') === `chat ${i}`))

    // Work in each worktree stays there; merging one chat brings only its work to your checkout.
    for (const [i, chat] of chats.entries()) await writeFile(join(chat.workingDirectory, `${i}.txt`), `${i}\n`)
    await client.call({ type: 'mergeSession', agent: chats[0]!.id })
    expect(existsSync(join(repo, '0.txt'))).toBe(true)
    expect(existsSync(join(repo, '1.txt'))).toBe(false)
    for (const [i, chat] of chats.slice(1).entries()) {
      expect(await git(chat.workingDirectory, ['log', '-1', '--format=%s'])).toBe('first')
      expect(await git(chat.workingDirectory, ['status', '--porcelain'])).toBe(`?? ${i + 1}.txt`)
      expect(existsSync(join(chat.workingDirectory, '0.txt'))).toBe(false)
    }
    // The next merge brings its own work, next to the first's; the merged chat goes on running.
    await client.call({ type: 'mergeSession', agent: chats[1]!.id })
    expect(await readdir(repo)).toEqual(expect.arrayContaining(['0.txt', '1.txt']))
    expect(existsSync(join(repo, '2.txt'))).toBe(false)
    expect(await git(chats[2]!.workingDirectory, ['status', '--porcelain'])).toBe('?? 2.txt')
    await client.call({ type: 'send', agent: chats[0]!.id, text: 'reply again' })
    await waitUntil('still running', () => replies.get(chats[0]!.id)?.join('') === 'chat 0again')

    client.close()
    await agentd.stopAll()
    await agentd.close()
    store.close()
    await dir.remove()
  })

  describe('merge_agent', () => {
    /** A repo with calc.py, a lead with a session branch, and helpers that act as each agent through its token. */
    async function setup() {
      const dir = await tempDir('agentd merge')
      const base = await realpath(dir.path)
      const repo = join(base, 'repo')
      await git(base, ['init', '-q', '-b', 'main', repo])
      for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await git(repo, ['config', ...setting])
      await writeFile(join(repo, 'calc.py'), 'def add(a, b):\n    return a + b\n')
      await git(repo, ['add', 'calc.py'])
      await git(repo, ['commit', '-q', '-m', 'first'])
      const tokens = new Map<string, string>()
      /** Launches held until their promise settles, by agent name; `starting` names those that have reached it. */
      const gates = new Map<string, Promise<void>>()
      const starting = new Set<string>()
      /** The model each start, resume or fork got, by agent name, in order. */
      const models = new Map<string, (string | undefined)[]>()
      const started = (config: LaunchConfig) => {
        tokens.set(config.name, config.agentToken)
        models.set(config.name, [...(models.get(config.name) ?? []), config.model])
      }
      class TokenFake extends FakeAgentAdapter {
        override async launch(config: LaunchConfig): Promise<AgentSession> {
          started(config)
          starting.add(config.name)
          await gates.get(config.name)
          return super.launch(config)
        }
        override fork(session: SessionRef, message: string, config: LaunchConfig): Promise<AgentSession> {
          started(config)
          return super.fork(session, message, config)
        }
        override resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession> {
          started(config)
          return super.resume(session, config)
        }
      }
      const store = Store.open(join(base, 'husshuss.db'))
      const worktrees = new WorktreeManager(join(base, 'trees'))
      const viaShim = (token: string, tool: string, args: Record<string, unknown>) => callControl(join(base, 'control.sock'), { token, tool, args })
      const agentd = new Agentd({ adapters: { fake: new TokenFake(undefined, viaShim) }, stamp: 's', onQuit: () => undefined, store, worktrees, temp: new TempDisk(join(base, 'temps'), '') })
      await agentd.listen(join(base, 'ui.sock'), join(base, 'control.sock'))
      let agents: AgentInfo[] = []
      const client = await UiClient.connect(join(base, 'ui.sock'), { agents: (list) => (agents = list), backlog: () => undefined, entry: () => undefined, closed: () => undefined })
      const lead = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: repo, readOnly: true })) as AgentInfo
      const control = (who: string, tool: string, args: Record<string, unknown>) => callControl(join(base, 'control.sock'), { token: tokens.get(who)!, tool, args })
      const ids = new Map<string, string>()
      const spawn = async (who: string, name: string, writes = true) => {
        const started = await control(who, 'spawn_agent', { task: 'reply ok', name, writes })
        const id = /agent_id ([\w-]+)/.exec(started.text)![1]!
        ids.set(name, id)
        await control(who, 'wait_for_agent', { agent_id: id })
        if (writes) await snapshotted(id)
        return join(base, 'trees', 'repo', `${name}-${id.replaceAll('-', '').slice(0, 8)}`)
      }
      /** Its finished messages, oldest first. */
      const messages = (agent: string) => store.entries(agent).flatMap((e) => (e.event.type === 'messageFinished' ? [e.event.id] : []))
      /** Waits until the files at each of its messages are recorded: tests change them right after a turn. */
      const snapshotted = (agent: string) => waitUntil('snapshots', () => messages(agent).every((m) => store.snapshot(agent, m)))
      const commit = async (folder: string, text: string, message: string) => {
        await writeFile(join(folder, 'calc.py'), text)
        await git(folder, ['commit', '-q', '-am', message])
      }
      const submit = (who: string) => control(who, 'submit_work', { goal: `${who} goal`, approach: `${who} approach`, assumptions: [`${who} assumption`] })
      const merge = (who: string, name: string) => control(who, 'merge_agent', { agent_id: ids.get(name) })
      const done = async () => {
        await agentd.stopAll()
        await agentd.close()
        client.close()
        store.close()
        await dir.remove()
      }
      return { base, repo, lead, store, worktrees, client, listed: () => agents, control, ids, spawn, commit, submit, merge, done, gates, starting, messages, snapshotted, models }
    }

    it('switches to I2 for long histories and serves only the caller’s frozen pending instructions', async () => {
      const { client, control, ids, spawn, store, done } = await setup()
      try {
        await spawn('lead', 'worker')
        const agent = ids.get('worker')!
        const { task_id } = JSON.parse((await control('worker', 'create_task', { title: 'Migration' })).text)
        await control('worker', 'claim_task', { task_id })
        const add = (text: string) => store.append(agent, { event: { type: 'userMessage', message: { author: 'user', text } }, status: 'idle' })
        add('Old schedule ' + 'x'.repeat(82_000)) // over the default limit of 20,000 estimated tokens
        const progress = await control('worker', 'update_task', { task_id, notes: '14 days', checkpoint: 'Pending launch' })
        expect(progress.isError).toBeFalsy()
        add('Corrected schedule')
        const result = await client.call({ type: 'handoff', agent, task: task_id, kind: 'fake' }) as AgentInfo
        expect(result.handoff?.strategy).toBe('I2')
        const pending = JSON.parse((await control('worker', 'handoff_history', { scope: 'pending' })).text)
        expect(pending.text).toContain('Corrected schedule')
        expect(pending.text).not.toContain('Old schedule')
        expect(pending.text).not.toContain('Continue task')
        expect((await control('lead', 'handoff_history', {})).isError).toBe(true)
      } finally { await done() }
    })

    it('hands a claimed task to a fresh session with dirty files and short history intact', async () => {
      const { client, control, ids, spawn, store, done, snapshotted } = await setup()
      try {
        const folder = await spawn('lead', 'worker')
        const agent = ids.get('worker')!
        const { task_id } = JSON.parse((await control('lead', 'create_task', { title: 'Finish calc' })).text)
        expect((await control('worker', 'claim_task', { task_id })).isError).toBeFalsy()
        expect((await control('lead', 'claim_task', { task_id })).isError).toBe(true)
        expect((await control('lead', 'update_task', { task_id, assignee: 'me' })).isError).toBe(true)
        await writeFile(join(folder, 'draft.txt'), 'keep')
        const switched = await client.call({ type: 'handoff', agent, task: task_id, kind: 'fake' }) as AgentInfo
        expect(switched.handoff).toMatchObject({ previous: 'fake', current: 'fake', trigger: 'manual', task: task_id, strategy: 'D' })
        expect(switched.workingDirectory).toBe(folder)
        expect(await readFile(join(folder, 'draft.txt'), 'utf8')).toBe('keep')
        expect(store.tasks(agent)[0]?.assignee).toBe(agent)
        await waitUntil('fresh prompt', () => store.entries(agent).slice(store.lastHandoff(agent)!.boundary).some(e => e.event.type === 'userMessage' && e.event.message.text.includes(task_id)))
        await snapshotted(agent)
      } finally { await done() }
    })

    /** `worker`, a sub-agent of the lead with a claimed task, and the call that hands it off. */
    async function claimed(model?: string) {
      const all = await setup()
      const started = await all.control('lead', 'spawn_agent', { task: 'reply ok', name: 'worker', writes: true, model })
      const id = /agent_id ([\w-]+)/.exec(started.text)![1]!
      await all.control('lead', 'wait_for_agent', { agent_id: id })
      const { task_id } = JSON.parse((await all.control('lead', 'create_task', { title: 'Finish calc' })).text) as { task_id: string }
      expect((await all.control('worker', 'claim_task', { task_id })).isError).toBeFalsy()
      const handoff = (agent = id, task = task_id) => all.client.call({ type: 'handoff', agent, task, kind: 'fake' })
      const status = (agent = id) => all.listed().find((a) => a.id === agent)?.status
      return { ...all, id, task_id, handoff, status }
    }

    it('brings the old CLI back when the new one fails to start, and tells the agent that waits', async () => {
      const { client, control, id, task_id, handoff, status, gates, store, done } = await claimed()
      try {
        await client.call({ type: 'send', agent: id, text: 'slow' })
        await waitUntil('busy', () => status() === 'running')
        const waiting = control('lead', 'wait_for_agent', { agent_id: id, timeout_seconds: 10 })
        await new Promise((resolve) => setTimeout(resolve, 100)) // the wait reaches agentd
        const broken = Promise.reject(new Error('not signed in'))
        broken.catch(() => undefined)
        gates.set('worker', broken)
        await expect(handoff()).rejects.toThrow('not signed in')
        expect((await waiting).text).toMatch(/handoff to Fake failed, so its task is unfinished\. It is on Fake, idle[^]*not signed in/)
        expect(status()).toBe('idle')
        expect(store.tasks(id)[0]).toMatchObject({ id: task_id, status: 'inProgress', assignee: id })
        expect(store.lastHandoff(id)).toBeUndefined()
        await client.call({ type: 'send', agent: id, text: 'reply still here' })
        await waitUntil('its answer', () => store.entries(id).some((e) => e.event.type === 'textDelta' && e.event.text.includes('here')))
      } finally { await done() }
    })

    it('lets the lead close, take or give away the task of a sub-agent that ended, and close one it left open', async () => {
      const { client, control, id, task_id, ids, spawn, lead, store, done } = await claimed()
      try {
        const task = (n = 0) => store.tasks(id)[n]!
        // Idle with the task still open: the lead can close it, but not take it.
        expect((await control('lead', 'update_task', { task_id, assignee: 'me' })).isError).toBe(true)
        expect((await control('lead', 'update_task', { task_id, notes: 'checked' })).isError).toBeFalsy()
        await spawn('lead', 'other')
        expect((await control('other', 'update_task', { task_id, status: 'done' })).isError).toBe(true)
        // Stopped: its task is anyone's.
        await client.call({ type: 'stop', agent: id })
        expect((await control('lead', 'update_task', { task_id, status: 'inProgress' })).isError).toBeFalsy()
        expect(task()).toMatchObject({ status: 'inProgress', assignee: lead.id })
        expect((await control('lead', 'update_task', { task_id, status: 'failed' })).isError).toBeFalsy()
        // Failed: spawn_agent gives it to another.
        const again = await control('lead', 'spawn_agent', { task: 'reply ok', name: 'again', writes: true, task_id })
        expect(again.isError).toBeFalsy()
        ids.set('again', /agent_id ([\w-]+)/.exec(again.text)![1]!)
        expect(task()).toMatchObject({ status: 'inProgress', assignee: ids.get('again') })
        expect((await control('lead', 'spawn_agent', { task: 'reply ok', name: 'third', writes: true, task_id })).text).toMatch(/already assigned/)
        await control('lead', 'wait_for_agent', { agent_id: ids.get('again') })
        expect((await control('lead', 'update_task', { task_id, status: 'done' })).isError).toBeFalsy()
      } finally { await done() }
    })

    it('gives the new CLI the result of a sub-agent the old one was waiting for', async () => {
      const { client, control, lead, handoff, status, store, done } = await claimed()
      try {
        const { task_id } = JSON.parse((await control('lead', 'create_task', { title: 'Lead work' })).text) as { task_id: string }
        await control('lead', 'claim_task', { task_id })
        const started = await control('lead', 'spawn_agent', { task: 'slow', name: 'child', writes: false })
        const child = /agent_id ([\w-]+)/.exec(started.text)![1]!
        const waiting = control('lead', 'wait_for_agent', { agent_id: child })
        await new Promise((resolve) => setTimeout(resolve, 100)) // the wait reaches agentd
        await handoff(lead.id, task_id)
        expect((await waiting).text).toMatch(/still working/)
        await waitUntil('the result', () =>
          store.entries(lead.id).slice(store.lastHandoff(lead.id)!.boundary).some((e) => e.event.type === 'userMessage' && e.event.message.text.includes('Sub-agent "child"')),
        )
        await waitUntil('the list shows the child done', () => status(child) === 'idle')
        client.close()
      } finally { await done() }
    })

    it('forks at a message from before a handoff, and keeps the picked model', async () => {
      const { client, id, handoff, messages, models, snapshotted, done } = await claimed('fake-small')
      try {
        await snapshotted(id)
        const old = messages(id).at(-1)!
        await handoff()
        expect(models.get('worker')).toEqual(['fake-small', 'fake-small'])
        await waitUntil('the new CLI answered', () => messages(id).length > 1)
        for (const message of [old, messages(id).at(-1)!]) {
          const fork = (await client.call({ type: 'fork', agent: id, message })) as AgentInfo
          expect(fork).toMatchObject({ kind: 'fake', model: 'fake-small' })
        }
      } finally { await done() }
    })

    it('opens a chat during its handoff, and sends your message to the new CLI', async () => {
      const { client, id, handoff, gates, starting, store, done } = await claimed()
      try {
        starting.delete('worker')
        const gate = Promise.withResolvers<void>()
        gates.set('worker', gate.promise)
        const switched = handoff()
        await waitUntil('launching', () => starting.has('worker'))
        await client.call({ type: 'watch', agent: id })
        const sent = client.call({ type: 'send', agent: id, text: 'reply after' })
        await expect(client.call({ type: 'stop', agent: id })).rejects.toThrow('Handoff in progress')
        gate.resolve()
        await switched
        await sent
        await waitUntil('your message', () => store.entries(id).slice(store.lastHandoff(id)!.boundary).some((e) => e.event.type === 'userMessage' && e.event.message.text === 'reply after'))
      } finally { await done() }
    })

    it("merges a writer into the session branch with its report, and sends a conflict back to the writer", async () => {
      const { lead, store, client, control, ids, spawn, commit, submit, merge, done } = await setup()
      const session = lead.sessionBranch!
      const adder = await spawn('lead', 'adder')

      // It needs a report, and nothing uncommitted in the writer's folder.
      expect(await merge('lead', 'adder')).toEqual({ text: "adder has no completion report, so its branch can't be merged. Ask it to commit its work and call submit_work.", isError: true })
      await commit(adder, 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n', 'Add mul')
      await submit('adder')
      // A change to a tracked file blocks the merge; an untracked file (build output, say) doesn't, but is named.
      await writeFile(join(adder, 'calc.py'), 'half done\n')
      await mkdir(join(adder, '__pycache__'))
      await writeFile(join(adder, '__pycache__', 'calc.pyc'), 'x')
      expect(await merge('lead', 'adder')).toEqual({ text: 'adder has uncommitted changes in its folder, so nothing was merged. Ask it to commit them:\n M calc.py', isError: true })
      await git(adder, ['checkout', 'calc.py'])

      const merged = await merge('lead', 'adder')
      const sha = await git(lead.workingDirectory, ['rev-parse', '--short', 'HEAD'])
      expect(merged).toEqual({
        text: `Merged adder: 1 commit from husshuss/adder-${ids.get('adder')!.replaceAll('-', '').slice(0, 8)} into ${session}, as ${sha}. These untracked files in its folder were not merged: __pycache__/. adder's work is done, so it was stopped. Its folder was kept because it holds files git doesn't track, until the user discards it.`,
      })
      expect(existsSync(join(lead.workingDirectory, '__pycache__'))).toBe(false)
      expect(await readFile(join(lead.workingDirectory, 'calc.py'), 'utf8')).toContain('def mul')
      expect(await git(lead.workingDirectory, ['log', '-1', '--format=%B'])).toBe(
        `HussHuss: merge adder (husshuss/adder-${ids.get('adder')!.replaceAll('-', '').slice(0, 8)})\n\nCompletion report\nGoal: adder goal\nApproach: adder approach\nAssumptions:\n- adder assumption`,
      )
      expect(store.merges(ids.get('adder')!)).toEqual([{ targetBranch: session, status: 'merged', commit: sha }])
      expect((await merge('lead', 'adder')).text).toBe(
        `${session} already has everything on husshuss/adder-${ids.get('adder')!.replaceAll('-', '').slice(0, 8)}: there was nothing to merge. adder's work is done, so it was stopped. Its folder was kept because it holds files git doesn't track, until the user discards it.`,
      )

      // Two writers change the same line. The second conflicts: the lead's folder stays as it was, and
      // that writer is told to bring the session branch into its own and resolve it.
      const one = await spawn('lead', 'one')
      const two = await spawn('lead', 'two')
      await commit(one, 'def add(a, b):\n    return b + a\n', 'Swap')
      await commit(two, 'def add(a, b):\n    return sum((a, b))\n', 'Use sum')
      await submit('one')
      await submit('two')
      expect((await merge('lead', 'one')).isError).toBeFalsy()
      const head = await git(lead.workingDirectory, ['rev-parse', 'HEAD'])
      const conflict = await merge('lead', 'two')
      expect(conflict.isError).toBe(true)
      expect(conflict.text).toContain(`Merging two into ${session} conflicts in:\ncalc.py\nNothing was changed in your folder. two was sent back`)
      expect(await git(lead.workingDirectory, ['rev-parse', 'HEAD'])).toBe(head)
      expect(await git(lead.workingDirectory, ['status', '--porcelain'])).toBe('')
      // wait_for_agent waits for this round, not the result it already gave.
      expect((await control('lead', 'wait_for_agent', { agent_id: ids.get('two') })).text).toContain(`Run git merge ${session} in your folder, resolve the conflicts, commit, and call submit_work again.`)
      await git(two, ['merge', session]).catch(() => undefined) // conflicts, as the writer would see
      await writeFile(join(two, 'calc.py'), 'def add(a, b):\n    return sum((b, a))\n')
      await git(two, ['commit', '-q', '-am', 'Resolve'])
      await submit('two')
      expect((await merge('lead', 'two')).text).toMatch(
        /^Merged two: 2 commits from husshuss\/two-\w+ into husshuss\/session-\w+, as \w+\. two's work is done, so it was stopped, and its branch and folder were removed\.$/,
      )
      expect(store.merges(ids.get('two')!).map((m) => m.status)).toEqual(['conflict', 'merged'])
      // Merged and clean, its worktree and branch are gone (T29), so it can't be merged or resumed again.
      expect(existsSync(two)).toBe(false)
      expect(await git(lead.workingDirectory, ['branch', '--list', 'husshuss/two-*'])).toBe('')
      expect((await merge('lead', 'two')).text).toBe("two's branch was already merged or discarded, and its folder removed.")
      await expect(client.call({ type: 'send', agent: ids.get('two')!, text: 'more' })).rejects.toThrow("can't be resumed")
      // adder's folder kept its untracked __pycache__, so it stays until the user discards it, after seeing what goes.
      expect(await client.call({ type: 'discardInfo', agent: ids.get('adder')! })).toEqual({ branch: expect.stringMatching(/^husshuss\/adder-/), commits: 0, files: ['__pycache__/'] })
      expect(existsSync(adder)).toBe(true)
      expect(await client.call({ type: 'discard', agent: ids.get('adder')! })).toMatch(/^Discarded adder's branch husshuss\/adder-\w+ and its folder\.$/)
      expect(existsSync(adder)).toBe(false)
      await waitUntil('lead told of the discard', () =>
        store.entries(lead.id).some((e) => e.event.type === 'userMessage' && e.event.message.text.startsWith("The user discarded adder's branch")),
      )
      await expect(client.call({ type: 'discard', agent: ids.get('adder')! })).rejects.toThrow('adder has no branch to discard')
      await done()
    })

    it("shows an agent's files, and its session's commits from the one it started from (T70)", async () => {
      const { base, lead, client, ids, spawn, commit, done } = await setup()
      const kid = await spawn('lead', 'kid')
      await commit(kid, 'changed\n', 'kid work')
      await writeFile(join(lead.workingDirectory, 'draft.txt'), 'd\n')
      const history = async (agent: string) => (await client.call({ type: 'history', agent })) as SessionHistory
      const seen = await history(lead.id)
      expect(await history(ids.get('kid')!)).toEqual(seen) // the session's, from any of its chats
      expect(seen).toMatchObject({ branch: lead.sessionBranch, working: { head: seen.base.hash, uncommitted: [{ status: 'A', path: 'draft.txt' }] } })
      expect(seen.commits).toMatchObject([{ parents: [seen.base.hash], branches: [expect.stringMatching(/^husshuss\/kid-/)], subject: 'kid work', files: [{ status: 'M', path: 'calc.py' }] }])
      const files = async (agent: string) => (await client.call({ type: 'files', agent, folders: ['', '..'] })) as AgentFiles
      expect((await files(lead.id)).changes).toEqual([{ status: 'A', path: 'draft.txt' }])
      const own = await files(ids.get('kid')!)
      expect(own.changes).toEqual([{ status: 'M', path: 'calc.py' }])
      expect(Object.keys(own.folders)).toEqual([''])
      expect(own.folders['']).toContainEqual({ name: 'calc.py', folder: false })

      // Its commands' temporary files are listed by their full paths, and only its own.
      expect(own.temp).toBeUndefined()
      const temp = join(base, 'temps', ids.get('kid')!.slice(0, 8))
      await mkdir(join(temp, 'repo'), { recursive: true })
      await writeFile(join(temp, 'repo/a.txt'), 'a\n')
      const opened = (await client.call({ type: 'files', agent: ids.get('kid')!, folders: ['', join(temp, 'repo'), join(temp, '..'), '/etc'] })) as AgentFiles
      expect(opened).toMatchObject({ temp, folders: { [temp]: [{ name: 'repo', folder: true }], [join(temp, 'repo')]: [{ name: 'a.txt', folder: false }] } })
      expect(Object.keys(opened.folders)).toHaveLength(3)
      expect((await files(lead.id)).temp).toBeUndefined()
      await client.call({ type: 'discard', agent: ids.get('kid')! })
      expect(existsSync(temp)).toBe(false)
      await done()
    })

    it("holds a merge for the user's review when the project or an agent asks for it", async () => {
      const { base, lead, store, worktrees, client, listed, control, ids, spawn, commit, submit, merge, done } = await setup()
      const session = lead.sessionBranch!
      const told = (text: string) => store.entries(lead.id).some((e) => e.event.type === 'userMessage' && e.event.message.author === 'system' && e.event.message.text.includes(text))
      const waiting = (name: string) => listed().find((a) => a.name === name)?.pendingMerge

      // With the project's review on, merge_agent waits, and the review shows on the agent with its report and diff.
      await client.call({ type: 'setProjectSettings', agent: lead.id, script: '', review: true })
      const adder = await spawn('lead', 'adder')
      await commit(adder, 'def add(a, b):\n    return a + b\n\n\ndef mul(a, b):\n    return a * b\n', 'Add mul')
      await submit('adder')
      expect((await merge('lead', 'adder')).text).toBe(`adder's merge into ${session} is waiting for the user's review. Their decision comes to you as a message; carry on meanwhile.`)
      expect((await merge('lead', 'adder')).text).toBe("adder is already waiting for the user's review, which shows its latest report.")
      await waitUntil('review shown', () => waiting('adder') !== undefined)
      const first = waiting('adder')!
      expect(first).toMatchObject({ into: session, by: lead.id, report: { goal: 'adder goal', approach: 'adder approach', assumptions: ['adder assumption'] } })
      expect(await client.call({ type: 'reviewDiff', merge: first.id })).toContain('+def mul(a, b):')
      expect(await git(lead.workingDirectory, ['log', '-1', '--format=%s'])).toBe('first') // nothing merged yet

      // Requesting changes sends adder back with the feedback and the rejected assumption, and tells the lead.
      await expect(client.call({ type: 'review', merge: first.id, report: first.report.id, approve: true, feedback: '', rejected: [0] })).rejects.toThrow('request changes instead of approving')
      await expect(client.call({ type: 'review', merge: first.id, report: first.report.id, approve: false, feedback: ' ', rejected: [] })).rejects.toThrow('Say what to change')
      expect(await client.call({ type: 'review', merge: first.id, report: first.report.id, approve: false, feedback: 'Add a docstring', rejected: [0] })).toBe('adder was sent back with your changes.')
      const changes = 'Add a docstring\n\nRejected assumptions:\n- adder assumption'
      expect(store.entries(ids.get('adder')!).some((e) => e.event.type === 'userMessage' && e.event.message.text.includes(changes))).toBe(true)
      await waitUntil('lead told of the changes', () => told(`The user asked adder for changes instead of merging it:\n\n${changes}\n\nadder was sent back`))
      expect(store.report(ids.get('adder')!)!.assumptions).toEqual([{ text: 'adder assumption', verdict: 'rejected' }])
      await waitUntil('review closed', () => waiting('adder') === undefined)
      await control('lead', 'wait_for_agent', { agent_id: ids.get('adder') })

      // It resubmits; the user approves, the merge goes in with the new report, and the lead is told.
      await commit(adder, '"""Calculator."""\n\n\ndef add(a, b):\n    return a + b\n\n\ndef mul(a, b):\n    return a * b\n', 'Docstring')
      await submit('adder')
      expect((await merge('lead', 'adder')).text).toContain("waiting for the user's review")
      await waitUntil('second review', () => waiting('adder') !== undefined)
      const second = waiting('adder')!
      // A new report while the merge waits replaces the old one: the review shows it, and the merge uses it.
      const resubmitted = await control('adder', 'submit_work', { goal: 'adder goal, take two', approach: 'adder approach', assumptions: [] })
      expect(resubmitted.text).toContain("Your merge waiting for the user's review now shows this report.")
      await waitUntil('new report shown', () => waiting('adder')?.report.goal === 'adder goal, take two')
      const third = waiting('adder')!
      expect(third.id).toBe(second.id)
      expect(third.report.id).not.toBe(second.report.id)
      expect((await merge('lead', 'adder')).text).toBe("adder is already waiting for the user's review, which shows its latest report.")
      // Deciding on the report you saw before it changed does nothing.
      await writeFile(join(adder, 'scratch.log'), 'untracked\n') // keeps adder's folder after the merge
      await expect(client.call({ type: 'review', merge: second.id, report: second.report.id, approve: true, feedback: '', rejected: [] })).rejects.toThrow(
        "adder handed in a new report after you opened this review. It's shown now: review it again.",
      )
      expect(await client.call({ type: 'review', merge: third.id, report: third.report.id, approve: true, feedback: '', rejected: [] })).toMatch(new RegExp(`^Merged adder: 2 commits from husshuss/adder-\\w+ into ${session}`))
      expect(await git(lead.workingDirectory, ['log', '-1', '--format=%B'])).toContain('Goal: adder goal, take two')
      await waitUntil('lead told of the approval', () => told('The user approved merging adder. Merged adder: 2 commits'))
      expect(await readFile(join(lead.workingDirectory, 'calc.py'), 'utf8')).toContain('Calculator.')
      expect(store.merges(ids.get('adder')!).map((m) => m.status)).toEqual(['rejected', 'merged'])
      await expect(client.call({ type: 'review', merge: second.id, report: third.report.id, approve: true, feedback: '', rejected: [] })).rejects.toThrow('no longer waiting for review')
      // Asking again for a branch that's already merged opens no new review.
      expect((await merge('lead', 'adder')).text).toContain(`${session} already has everything on husshuss/adder-`)
      expect(waiting('adder')).toBeUndefined()
      expect(store.merges(ids.get('adder')!).map((m) => m.status)).toEqual(['rejected', 'merged'])

      // An agent's own setting covers the agents under it; with the project's off, the others merge at once.
      await client.call({ type: 'setProjectSettings', agent: lead.id, script: '', review: false })
      await spawn('lead', 'writer')
      await client.call({ type: 'setReview', agent: ids.get('writer')!, on: true })
      await waitUntil('writer reviewed', () => listed().find((a) => a.name === 'writer')?.review === true)
      const sub = await spawn('writer', 'sub')
      await commit(sub, 'def add(a, b):\n    return a + b  # sub\n', 'Sub')
      await submit('sub')
      expect((await merge('writer', 'sub')).text).toContain("waiting for the user's review")
      const other = await spawn('lead', 'other')
      await writeFile(join(other, 'other.txt'), 'other\n')
      await git(other, ['add', 'other.txt'])
      await git(other, ['commit', '-q', '-m', 'Other'])
      await submit('other')
      expect((await merge('lead', 'other')).text).toMatch(/^Merged other: 1 commit/)

      // A review still waiting comes back after a restart.
      const restarted = new Agentd({ adapters: { fake: new FakeAgentAdapter() }, stamp: 's', onQuit: () => undefined, store, worktrees })
      await restarted.listen(join(base, 'two.sock'))
      await restarted.reattach()
      let after: AgentInfo[] = []
      const again = await UiClient.connect(join(base, 'two.sock'), { agents: (list) => (after = list), backlog: () => undefined, entry: () => undefined, closed: () => undefined })
      await waitUntil('agents after restart', () => after.some((a) => a.pendingMerge))
      expect(after.filter((a) => a.pendingMerge).map((a) => [a.name, a.pendingMerge!.by])).toEqual([['sub', ids.get('writer')]])
      expect(after.find((a) => a.name === 'writer')!.review).toBe(true)
      again.close()
      await restarted.close()
      await done()
    })

    it('lets an agent message, check on and stop the agents under it, ask the user, and keep a task list (T33)', async () => {
      const { lead, store, client, listed, control, ids, spawn, done, gates, starting } = await setup()
      const id = (name: string) => ids.get(name)!
      const info = (name: string) => listed().find((a) => a.name === name)!
      const told = (who: string, text: string) => store.entries(who).some((e) => e.event.type === 'userMessage' && e.event.message.text.includes(text))
      await spawn('lead', 'w')
      await spawn('w', 'ws')
      await spawn('lead', 'r', false)

      // An agent reaches only the agents under it; the main agent reaches all of them.
      for (const tool of ['send_to_agent', 'get_agent_status', 'stop_agent', 'wait_for_agent', 'merge_agent'])
        expect(await control('r', tool, { agent_id: id('w'), message: 'hi' })).toEqual({ text: `no sub-agent ${id('w')} of yours`, isError: true })
      expect((await control('ws', 'get_agent_status', { agent_id: id('w') })).isError).toBe(true)
      expect((await control('w', 'get_agent_status', { agent_id: id('ws') })).isError).toBeFalsy()

      // get_agent_status says what the agent is doing, with its sub-agents and last result.
      const w = JSON.parse((await control('lead', 'get_agent_status', { agent_id: id('w') })).text)
      expect(w).toMatchObject({ name: 'w', status: 'idle', parent_id: lead.id, writes: true, sub_agents: [{ agent_id: id('ws'), name: 'ws', status: 'idle' }] })
      // Under load ws's result can reach w as a message after w's turn, and w's fake echoes it: its last result then ends in "ok".
      expect(w.last_result).toMatch(/(^|\n)ok$/)
      expect(w.meaning).toBe('Not working: waiting for a message. Its last turn finished: last_result has its result.')

      // send_to_agent: the direct parent's message goes as it is, and the reply comes back to the sender.
      expect((await control('w', 'send_to_agent', { agent_id: id('ws'), message: 'reply pong' })).text).toBe(
        'Sent to ws. Its reply comes back to you like a result: call wait_for_agent, or it is sent to you as a message.',
      )
      expect((await control('w', 'wait_for_agent', { agent_id: id('ws') })).text).toBe('pong')
      // The main agent can message a grandchild; it's told who it's from, and the reply goes to the main agent, not to ws's parent.
      await control('lead', 'send_to_agent', { agent_id: id('ws'), message: 'reply hello' })
      await waitUntil('reply to the lead', () => told(lead.id, `Sub-agent "ws" (agent_id ${id('ws')}) finished:\n\necho: From lead:\n\nreply hello`))
      // Not 'Sub-agent "ws"': under load ws's "pong" can finish before w waits, and is then also sent to w as a message.
      expect(told(id('w'), 'reply hello')).toBe(false)

      // stop_agent stops the agent and everything under it, and leaves the rest alone.
      expect((await control('lead', 'stop_agent', { agent_id: id('w') })).text).toBe(
        'Stopped w, and its sub-agents ws. Their branches and folders are kept: you can still merge or discard them, and send_to_agent resumes one.',
      )
      await waitUntil('both stopped', () => info('w').status === 'done' && info('ws').status === 'done')
      expect(info('r').status).toBe('idle')
      expect((await control('lead', 'stop_agent', { agent_id: id('w') })).text).toBe('w and its sub-agents had already ended.')
      // send_to_agent resumes an ended agent.
      await control('lead', 'send_to_agent', { agent_id: id('w'), message: 'reply back' })
      expect((await control('lead', 'wait_for_agent', { agent_id: id('w') })).text).toBe('back')
      expect(info('ws').status).toBe('done')
      // A sub-agent that finishes starting while its parent is being stopped is stopped too.
      let open = () => {}
      gates.set('late', new Promise<void>((resolve) => (open = resolve)))
      const late = control('w', 'spawn_agent', { task: 'reply ok', name: 'late' })
      await waitUntil('late starting', () => starting.has('late'))
      const stopping = control('lead', 'stop_agent', { agent_id: id('w') })
      await waitUntil('w stopped', () => info('w').status === 'done')
      open()
      expect(await late).toEqual({ text: 'You were stopped while it started, so it was stopped too.', isError: true })
      await waitUntil('late stopped', () => info('late')?.status === 'done')
      expect((await stopping).text).toMatch(/^Stopped w\./)
      expect((await control('w', 'spawn_agent', { task: 'reply ok', name: 'later' })).text).toBe('You are being stopped, so you can start no sub-agents.')

      // ask_user shows a question card in the asking agent's chat and returns the user's answer.
      const card = () => store.entries(id('r')).findLast((e) => e.event.type === 'request')?.event
      const ask = (question: string) => client.call({ type: 'send', agent: id('r'), text: `call ask_user ${JSON.stringify({ question, options: ['red', 'blue'] })}` })
      await ask('Which colour?')
      await waitUntil('question card', () => info('r').status === 'waitingInput')
      const asked = card()!
      expect(asked).toMatchObject({ request: { kind: { type: 'question', questions: [{ text: 'Which colour?', options: [{ label: 'red' }, { label: 'blue' }], multiSelect: false }] } } })
      const request = asked.type === 'request' ? asked.request.id : ''
      await expect(client.call({ type: 'respond', agent: id('r'), request, answer: { type: 'allow' } })).rejects.toThrow('Answer the question with one answer.')
      await client.call({ type: 'respond', agent: id('r'), request, answer: { type: 'answers', answers: ['blue'] } })
      await waitUntil('answered', () => info('r').status === 'idle')
      const results = store.entries(id('r')).flatMap((e) => (e.event.type === 'toolCallFinished' ? [e.event.result.output] : []))
      expect(results.at(-1)).toBe('The user answered: blue')
      expect(store.entries(id('r')).find((e) => e.event.type === 'requestResolved' && e.event.id === request)?.answer).toEqual({ type: 'answers', answers: ['blue'] })
      // A question still open when the turn ends is withdrawn.
      await ask('Which shape?')
      await waitUntil('second card', () => info('r').status === 'waitingInput')
      const second = card()!
      await client.call({ type: 'interrupt', agent: id('r') })
      await waitUntil('withdrawn', () => info('r').status === 'idle')
      expect(store.entries(id('r')).some((e) => e.event.type === 'requestResolved' && second.type === 'request' && e.event.id === second.request.id)).toBe(true)

      // The task list is shared by the session: blocked_by must name its tasks and can't loop, and the assignee must be reachable.
      const create = async (who: string, args: Record<string, unknown>) => JSON.parse((await control(who, 'create_task', args)).text) as { task_id: string }
      const build = await create('lead', { title: 'Build mul', assignee: id('w') })
      const docs = await create('lead', { title: 'Document mul', blocked_by: [build.task_id], notes: 'README' })
      expect((await control('lead', 'create_task', { title: 'x', blocked_by: ['nope'] })).text).toBe("no task nope in this session's list")
      expect((await control('r', 'create_task', { title: 'x', assignee: id('w') })).text).toBe(`no sub-agent ${id('w')} of yours`)
      expect((await control('lead', 'update_task', { task_id: build.task_id, blocked_by: [docs.task_id] })).text).toBe('blocked_by would make the task wait for itself')
      expect((await control('lead', 'update_task', { task_id: build.task_id, status: 'finished' })).text).toBe('status must be one of: todo, inProgress, done, failed')
      expect(JSON.parse((await control('ws', 'list_tasks', {})).text)).toEqual([
        { task_id: build.task_id, title: 'Build mul', status: 'todo', assignee: { agent_id: id('w'), name: 'w' } },
        { task_id: docs.task_id, title: 'Document mul', status: 'todo', notes: 'README', blocked_by: [build.task_id], waiting_for: [build.task_id] },
      ])
      await control('w', 'update_task', { task_id: build.task_id, status: 'done' })
      expect(JSON.parse((await control('lead', 'list_tasks', {})).text)[1]).toMatchObject({ blocked_by: [build.task_id], waiting_for: [] })
      expect(store.tasks(lead.id).map((t) => t.status)).toEqual(['done', 'todo'])
      await done()
    })

    it('shows the task list on the main agent, and moves each task with its work (T34)', async () => {
      const { base, lead, client, listed, control, ids, commit, submit, merge, done, store } = await setup()
      const tasks = () => listed().find((a) => a.id === lead.id)?.tasks?.map((t) => [t.title, t.status, t.assignee && listed().find((a) => a.id === t.assignee)?.name])
      const create = async (title: string) => (JSON.parse((await control('lead', 'create_task', { title })).text) as { task_id: string }).task_id
      const start = async (name: string, task_id: string) => {
        const started = await control('lead', 'spawn_agent', { task: 'reply ok', name, task_id })
        const id = /agent_id ([\w-]+)/.exec(started.text)![1]!
        ids.set(name, id)
        await control('lead', 'wait_for_agent', { agent_id: id })
        return { text: started.text, folder: join(base, 'trees', 'repo', `${name}-${id.replaceAll('-', '').slice(0, 8)}`) }
      }
      const mul = await create('Add mul')
      const sub = await create('Add sub')
      await waitUntil('tasks shown', () => tasks()?.length === 2)
      expect(tasks()).toEqual([['Add mul', 'todo', undefined], ['Add sub', 'todo', undefined]])
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', name: 'x', task_id: 'nope' })).text).toBe("no task nope in this session's list")

      // Starting a sub-agent on a task assigns it; merging its branch marks the task done.
      const adder = await start('adder', mul)
      expect(adder.text).toContain('It is assigned "Add mul", now inProgress; merging its branch marks it done.')
      await waitUntil('in progress', () => tasks()?.[0]?.[1] === 'inProgress')
      expect(tasks()?.[0]).toEqual(['Add mul', 'inProgress', 'adder'])
      await commit(adder.folder, 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n', 'Add mul')
      await submit('adder')
      expect((await merge('lead', 'adder')).text).toMatch(/^Merged adder/)
      await waitUntil('done', () => tasks()?.[0]?.[1] === 'done')

      // Discarding its branch marks it failed.
      await start('subber', sub)
      await client.call({ type: 'discard', agent: ids.get('subber')! })
      await waitUntil('failed', () => tasks()?.[1]?.[1] === 'failed')
      expect(tasks()).toEqual([['Add mul', 'done', 'adder'], ['Add sub', 'failed', 'subber']])
      expect(listed().filter((a) => a.tasks).map((a) => a.id)).toEqual([lead.id])

      // What each task's work spent (T61): its sub-agent's model calls, from when it started to when it ended.
      const taskList = () => listed().find((a) => a.id === lead.id)!.tasks!
      const [mulTask] = taskList()
      expect(mulTask!.spent).toEqual({ input: 1000, cachedInput: 800, output: 50, calls: 1, ms: 5 })
      expect(mulTask!.finishedAt! >= mulTask!.startedAt!).toBe(true)
      expect(listed().find((a) => a.id === ids.get('adder'))?.spent).toMatchObject({ calls: 1 })
      // A task the main agent does itself counts only its calls while the task ran.
      const leadCalls = () => listed().find((a) => a.id === lead.id)?.spent?.calls ?? 0
      const turn = async (text: string) => {
        const before = leadCalls()
        await client.call({ type: 'send', agent: lead.id, text })
        await waitUntil(text, () => leadCalls() > before)
      }
      await turn('reply before')
      const own = await create('Fix a typo')
      // It doesn't know its own agent_id: starting an unassigned task makes it its own.
      await control('lead', 'update_task', { task_id: own, status: 'inProgress' })
      expect(taskList()[2]!.assignee).toBe(lead.id)
      expect(JSON.parse((await control('lead', 'update_task', { task_id: own, assignee: 'me' })).text).assignee.agent_id).toBe(lead.id)
      await turn('reply fixed')
      await control('lead', 'update_task', { task_id: own, status: 'done' })
      await turn('reply after')
      const fix = taskList()[2]!
      const inWindow = store.entries(lead.id).filter((e) => e.event.type === 'usage' && e.at! >= fix.startedAt! && e.at! <= fix.finishedAt!).length
      expect(fix.spent?.calls).toBe(inWindow)
      expect(inWindow).toBeGreaterThanOrEqual(1)
      expect(inWindow).toBeLessThan(leadCalls())
      await done()
    })

    it('refuses a small writer unless only a sub-agent gives what it needs, and keeps each task\'s size (T62)', async () => {
      const { lead, listed, control, spawn, done } = await setup()
      // A caller that can write: a writer of the read-only lead's.
      await spawn('lead', 'w')
      const refused = /^Small tasks cost more delegated: a sub-agent adds about 90k tokens and 15 s of fixed steps/
      expect((await control('w', 'spawn_agent', { task: 'reply ok', size: 'S' })).text).toMatch(refused)
      expect((await control('w', 'spawn_agent', { task: 'reply ok', size: 'S', reason: 'parallel' })).text).toMatch(refused)
      expect((await control('w', 'spawn_agent', { task: 'reply ok', size: 'XL' })).text).toBe('size must be one of: S, M, L')
      // A task's size counts when spawn_agent gives none.
      const small = JSON.parse((await control('w', 'create_task', { title: 'Fix a typo', size: 'S' })).text).task_id as string
      expect((await control('w', 'spawn_agent', { task: 'reply ok', task_id: small })).text).toMatch(refused)
      // Reading, a branch of its own, or another CLI are reasons only a sub-agent gives.
      expect((await control('w', 'spawn_agent', { task: 'reply ok', size: 'S', writes: false })).text).toMatch(/^Started sub-agent/)
      expect((await control('w', 'spawn_agent', { task: 'reply ok', task_id: small, reason: 'isolation' })).text).toMatch(/^Started sub-agent/)
      // A read-only lead can't do it itself, so it isn't refused.
      const big = JSON.parse((await control('lead', 'create_task', { title: 'Port the parser', size: 'L' })).text).task_id as string
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', size: 'S' })).text).toMatch(/^Started sub-agent/)
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', task_id: big, reason: 'parallel' })).text).toMatch(/^Started sub-agent/)
      await waitUntil('tasks', () => !!listed().find((a) => a.id === lead.id)?.tasks?.every((t) => t.status === 'inProgress'))
      expect(listed().find((a) => a.id === lead.id)!.tasks!.map((t) => [t.title, t.size, t.reason])).toEqual([
        ['Fix a typo', 'S', 'isolation'],
        ['Port the parser', 'L', 'parallel'],
      ])
      await done()
    })

    it('starts a sub-agent on a model its CLI lists, and keeps that model when it resumes (T63)', async () => {
      const { client, listed, control, store, models, done } = await setup()
      const tools = JSON.parse((await control('lead', 'tools', {})).text) as { name: string; inputSchema: { properties: Record<string, { enum?: string[]; description?: string }> } }[]
      const spawn = tools.find((t) => t.name === 'spawn_agent')!.inputSchema.properties
      expect(spawn.agent_type?.enum).toEqual(['fake'])
      expect(spawn.model?.description).toContain('Fake: fake-1, the default; fake-small, for tests of a picked model.')
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', name: 'big', model: 'gpt-9' })).text).toBe('model for Fake must be one of: fake-1, fake-small')
      const reply = await control('lead', 'spawn_agent', { task: 'reply ok', name: 'small', model: 'fake-small', writes: false })
      const id = /agent_id ([\w-]+)/.exec(reply.text)![1]!
      await control('lead', 'wait_for_agent', { agent_id: id })
      expect(listed().find((a) => a.id === id)?.model).toBe('fake-small')
      expect(store.agents().find((a) => a.id === id)?.model).toBe('fake-small')
      await client.call({ type: 'stop', agent: id })
      await waitUntil('stopped', () => listed().find((a) => a.id === id)?.status === 'done')
      await client.call({ type: 'send', agent: id, text: 'reply again' })
      expect(models.get('small')).toEqual(['fake-small', 'fake-small'])
      expect(models.get('lead')).toEqual([undefined])
      await done()
    })

    it('tells the parent when you message its sub-agent directly (T36)', async () => {
      const { lead, store, client, control, ids, spawn, done } = await setup()
      await spawn('lead', 'helper', false)
      const helper = ids.get('helper')!
      // Only notes about your message: under load helper's first "ok" can finish before spawn's wait, and is then also sent to the lead.
      const told = () => store.entries(lead.id).flatMap((e) => (e.event.type === 'userMessage' && e.event.message.author === 'system' && e.event.message.text.includes('messaged helper directly') ? [e.event.message.text] : []))
      // Your message to it starts a turn the lead didn't ask for: its reply reaches the lead saying so.
      await client.call({ type: 'send', agent: helper, text: 'reply hello' })
      await waitUntil('told', () => told().length > 0)
      expect(told()).toEqual([
        `Sub-agent "helper" (agent_id ${helper}) finished:\n\nThe user messaged helper directly, so this turn wasn't one you asked for. They wrote:\n> reply hello\n\nhelper's reply:\nhello`,
      ])
      // A turn the lead asked for comes back as it is.
      await control('lead', 'send_to_agent', { agent_id: helper, message: 'reply again' })
      expect((await control('lead', 'wait_for_agent', { agent_id: helper })).text).toBe('again')
      await done()
    })

    it('starts sub-agents at any depth, and as many at once as asked (T64)', async () => {
      const { control, spawn, done } = await setup()
      // lead → one → two → three → four: past the old limit of 3 levels.
      await spawn('lead', 'one', false)
      await spawn('one', 'two', false)
      await spawn('two', 'three', false)
      expect((await control('three', 'spawn_agent', { task: 'reply ok', name: 'four', writes: false })).text).toMatch(/^Started sub-agent "four"/)

      // Nine asking a question work at once: past the old limit of 8.
      for (let i = 0; i < 9; i++) expect((await control('lead', 'spawn_agent', { task: 'question', name: `q${i}`, writes: false })).text).toMatch(/^Started sub-agent/)
      await done()
    })

    it("refuses a report whose branch conflicts with its parent's (T56)", async () => {
      const { lead, spawn, commit, submit, merge, done } = await setup()
      const session = lead.sessionBranch!
      const state = async (folder: string) => [await git(folder, ['rev-parse', 'HEAD']), await git(folder, ['status', '--porcelain'])]
      const first = await spawn('lead', 'first')
      const second = await spawn('lead', 'second')
      const third = await spawn('lead', 'third')
      await commit(first, 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n', 'Add mul')
      await submit('first')
      await merge('lead', 'first')

      // The same line, changed on a branch from before that merge: refused, and neither folder changes.
      await commit(second, 'def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n', 'Add sub')
      const before = [await state(second), await state(lead.workingDirectory)]
      const refused = await submit('second')
      expect(refused.isError).toBe(true)
      expect(refused.text).toBe(
        `Your report wasn't handed in: your branch conflicts with ${session}, which has changed since you started, in:\ncalc.py\n` +
          `Run git merge ${session} in your folder, resolve the conflicts, commit, and call submit_work again.`,
      )
      expect([await state(second), await state(lead.workingDirectory)]).toEqual(before)
      expect((await merge('lead', 'second')).text).toBe('second has no completion report, so its branch can\'t be merged. Ask it to commit its work and call submit_work.')

      // Resolved in its own folder, it hands in, and the lead's merge is clean the first time.
      await git(second, ['merge', session]).catch(() => undefined)
      await writeFile(join(second, 'calc.py'), 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n\ndef sub(a, b):\n    return a - b\n')
      await git(second, ['commit', '-qam', 'Merge session'])
      expect((await submit('second')).text).toMatch(/^Report submitted\./)
      expect((await merge('lead', 'second')).text).toMatch(/^Merged second: 2 commits/)

      // A writer whose change merges cleanly hands in as before.
      await writeFile(join(third, 'notes.txt'), 'notes\n')
      await git(third, ['add', 'notes.txt'])
      await git(third, ['commit', '-qm', 'Notes'])
      expect((await submit('third')).text).toMatch(/^Report submitted\./)
      expect((await merge('lead', 'third')).text).toMatch(/^Merged third: 1 commit/)
      await done()
    })

    it('holds a launch until the writers it waits for are merged (T55)', async () => {
      const { base, lead, store, client, control, ids, spawn, commit, submit, merge, done } = await setup()
      const told = (text: string) => store.entries(lead.id).some((e) => e.event.type === 'userMessage' && e.event.message.text.includes(text))
      const hold = async (name: string, after: string[]) => {
        const held = await control('lead', 'spawn_agent', { task: 'reply ok', name, after })
        const id = /agent_id ([\w-]+)/.exec(held.text)?.[1]
        if (id) ids.set(name, id)
        return held.text
      }
      const mulFolder = await spawn('lead', 'mul')
      const subFolder = await spawn('lead', 'sub')
      await spawn('lead', 'reader', false)

      // Held until both are merged; nothing else can name it yet.
      expect(await hold('docs', [ids.get('mul')!, ids.get('sub')!])).toMatch(/^Held sub-agent "docs" with agent_id [\w-]+: it starts once mul and sub are merged into your branch/)
      const docs = ids.get('docs')!
      expect(JSON.parse((await control('lead', 'list_agents', {})).text)).toContainEqual(expect.objectContaining({ agent_id: docs, status: 'held', starts_after_merging: 'mul and sub' }))
      expect((await control('lead', 'wait_for_agent', { agent_id: docs })).text).toMatch(/^docs hasn't started: it starts once mul and sub are merged/)
      expect((await control('lead', 'send_to_agent', { agent_id: docs, message: 'hi' })).text).toMatch(/^docs hasn't started yet/)
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', after: [ids.get('reader')] })).text).toBe("after names writers you started, each on its own branch: reader isn't one.")
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', after: ['nope'] })).text).toBe('no sub-agent nope of yours')

      // The first merge leaves it held, and names the writer still at work on an older branch.
      await commit(mulFolder, 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n', 'Add mul')
      await submit('mul')
      const first = (await merge('lead', 'mul')).text
      expect(first).toContain(`These writers of yours are still at work on branches started before this merge, so they don't have it: sub (agent_id ${ids.get('sub')}).`)
      expect(first).not.toContain('docs')

      // The second starts it, from the commit with both.
      await writeFile(join(subFolder, 'sub.py'), 'def sub(a, b):\n    return a - b\n')
      await git(subFolder, ['add', 'sub.py'])
      await git(subFolder, ['commit', '-q', '-m', 'Add sub'])
      await submit('sub')
      const second = (await merge('lead', 'sub')).text
      expect(second).toMatch(new RegExp(`Now that its wait is over: Started sub-agent "docs" with agent_id ${docs}\\. It works on its own branch`))
      expect(second).not.toContain('still at work')
      const docsFolder = join(base, 'trees', 'repo', `docs-${docs.replaceAll('-', '').slice(0, 8)}`)
      expect(await readFile(join(docsFolder, 'calc.py'), 'utf8')).toContain('def mul')
      expect(existsSync(join(docsFolder, 'sub.py'))).toBe(true)
      expect((await control('lead', 'wait_for_agent', { agent_id: docs })).text).toBe('ok')

      // Discarding what it waits for cancels it, and what waits on it in turn; stopping a held one cancels it.
      await spawn('lead', 'w')
      await hold('tests', [ids.get('w')!])
      await hold('notes', [ids.get('tests')!])
      await hold('extra', [ids.get('docs')!])
      expect((await control('lead', 'stop_agent', { agent_id: ids.get('extra') })).text).toBe(`Held sub-agent "extra" (agent_id ${ids.get('extra')}) was cancelled, so it never started: you stopped it.`)
      await client.call({ type: 'discard', agent: ids.get('w')! })
      await waitUntil('told', () => told(`Held sub-agent "tests" (agent_id ${ids.get('tests')}) was cancelled, so it never started: the user discarded w's branch.`))
      await waitUntil('told', () => told(`Held sub-agent "notes" (agent_id ${ids.get('notes')}) was cancelled, so it never started: tests, which it waited for, was cancelled.`))
      expect((await control('lead', 'wait_for_agent', { agent_id: ids.get('tests') })).text).toBe(`no sub-agent ${ids.get('tests')} of yours`)
      await done()
    })

    it("holds a blocked task until the writers of what it needs are merged, and refuses one whose input hasn't started (T64)", async () => {
      const { base, control, ids, commit, submit, merge, snapshotted, done } = await setup()
      const task = async (title: string, blocked_by: string[] = []) => JSON.parse((await control('lead', 'create_task', { title, blocked_by })).text).task_id as string
      const code = await task('Add mul')
      const docs = await task('Document mul', [code])
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', name: 'docs', task_id: docs })).text).toBe(
        '"Document mul" needs "Add mul" first, which hasn\'t started. Start it first; then start this one, which is held until that work is merged into your branch.',
      )

      const mul = /agent_id ([\w-]+)/.exec((await control('lead', 'spawn_agent', { task: 'reply ok', name: 'mul', task_id: code })).text)![1]!
      ids.set('mul', mul)
      await control('lead', 'wait_for_agent', { agent_id: mul })
      await snapshotted(mul)
      // Started right away, it is held on the writer of what it needs.
      expect((await control('lead', 'spawn_agent', { task: 'reply ok', name: 'docs', task_id: docs })).text).toMatch(/^Held sub-agent "docs" with agent_id [\w-]+: it starts once mul is merged into your branch/)

      await commit(join(base, 'trees', 'repo', `mul-${mul.replaceAll('-', '').slice(0, 8)}`), 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n', 'Add mul')
      await submit('mul')
      expect((await merge('lead', 'mul')).text).toMatch(/Now that its wait is over: Started sub-agent "docs"/)
      await done()
    })

    it("gives a busy sub-agent its parent's message mid-turn, and the reply goes back to the sender (T64)", async () => {
      const { store, client, control, done } = await setup()
      const asker = /agent_id ([\w-]+)/.exec((await control('lead', 'spawn_agent', { task: 'question', name: 'asker', writes: false })).text)![1]!
      const asked = () => store.entries(asker).flatMap((e) => (e.event.type === 'request' ? [e.event.request.id] : []))[0]
      await waitUntil('question', () => !!asked())
      expect((await control('lead', 'send_to_agent', { agent_id: asker, message: 'use blue' })).text).toMatch(/^Sent to asker\. It is in the middle of a turn: it reads your message at its next step/)
      await client.call({ type: 'respond', agent: asker, request: asked()!, answer: { type: 'answers', answers: ['red'] } })
      // It read it in that turn, and it isn't told to the lead as yours.
      expect((await control('lead', 'wait_for_agent', { agent_id: asker })).text).toBe('Also read: use blue')
      await done()
    })

    it("ends a wait early when a message reaches the waiter mid-turn, such as another sub-agent's result (T64)", async () => {
      const { lead, store, client, control, done } = await setup()
      // The lead mid-turn, asking you a question.
      await client.call({ type: 'send', agent: lead.id, text: 'question' })
      await waitUntil('lead asks', () => store.entries(lead.id).some((e) => e.event.type === 'request'))
      const start = async (name: string, task: string) => /agent_id ([\w-]+)/.exec((await control('lead', 'spawn_agent', { task, name, writes: false })).text)![1]!
      const slow = await start('slow', 'question')
      const waiting = control('lead', 'wait_for_agent', { agent_id: slow })
      await new Promise((resolve) => setTimeout(resolve, 200)) // the wait is under way
      await start('quick', 'reply done')
      expect((await waiting).text).toBe('slow is still working. A message came for you meanwhile: the message follows this result. Act on it, then call wait_for_agent again if you still need slow.')
      // The result reached it mid-turn, rather than waiting for its turn to end.
      expect(store.entries(lead.id).some((e) => e.event.type === 'userMessage' && e.event.message.midTurn && e.event.message.text.includes('Sub-agent "quick"'))).toBe(true)
      await done()
    })

    it('merges several writers into one branch, one after another or all at once', async () => {
      const { lead, client, listed, spawn, submit, merge, done } = await setup()
      const session = lead.sessionBranch!
      const write = async (folder: string, file: string, text: string) => {
        await writeFile(join(folder, file), text)
        await git(folder, ['add', file])
        await git(folder, ['commit', '-q', '-m', `Add ${file}`])
      }
      const folders = new Map<string, string>()
      const writers = async (who: string, names: string[]) => {
        for (const name of names) {
          folders.set(name, await spawn(who, name))
          await write(folders.get(name)!, `${name}.py`, `${name} = 1\n`)
          await submit(name)
        }
      }
      const files = async (folder: string) => (await git(folder, ['ls-files'])).split('\n').sort()
      const gone = async (name: string) => !existsSync(folders.get(name)!) && (await git(lead.workingDirectory, ['branch', '--list', `husshuss/${name}-*`])) === ''

      // Three writers branched from the same commit, merged at the same moment: each merge waits for the one before.
      await writers('lead', ['a', 'b', 'c'])
      const merged = await Promise.all(['a', 'b', 'c'].map((name) => merge('lead', name)))
      for (const [i, name] of ['a', 'b', 'c'].entries())
        expect(merged[i]!.text).toMatch(new RegExp(`^Merged ${name}: 1 commit from husshuss/${name}-\\w+ into ${session}, as \\w+\\. ${name}'s work is done, so it was stopped, and its branch and folder were removed\\.$`))
      expect(await files(lead.workingDirectory)).toEqual(['a.py', 'b.py', 'c.py', 'calc.py'])
      const subjects = (await git(lead.workingDirectory, ['log', '--merges', '--format=%s'])).split('\n').sort()
      expect(subjects).toEqual(['a', 'b', 'c'].map((name) => expect.stringMatching(new RegExp(`^HussHuss: merge ${name} \\(husshuss/${name}-\\w+\\)$`))))
      expect(await git(lead.workingDirectory, ['status', '--porcelain'])).toBe('')
      for (const name of ['a', 'b', 'c']) expect(await gone(name)).toBe(true)

      // A writer merges its own two sub-agents at once, then the lead merges it, bringing in both.
      await writers('lead', ['mid'])
      await writers('mid', ['x', 'y'])
      const inner = await Promise.all(['x', 'y'].map((name) => merge('mid', name)))
      expect(inner.map((m) => m.isError ?? false)).toEqual([false, false])
      expect(await files(folders.get('mid')!)).toEqual(['a.py', 'b.py', 'c.py', 'calc.py', 'mid.py', 'x.py', 'y.py'])
      expect(await git(lead.workingDirectory, ['ls-files', 'x.py'])).toBe('') // not in the session branch until mid is merged
      await submit('mid')
      expect((await merge('lead', 'mid')).text).toMatch(/^Merged mid: 5 commits from husshuss\/mid-\w+/) // its own, its two sub-agents', and their two merges
      expect(await files(lead.workingDirectory)).toEqual(['a.py', 'b.py', 'c.py', 'calc.py', 'mid.py', 'x.py', 'y.py'])
      for (const name of ['mid', 'x', 'y']) expect(await gone(name)).toBe(true)

      // With review on, two merges wait; approving both at once merges both.
      const { script } = (await client.call({ type: 'projectSettings', agent: lead.id })) as { script: string }
      await client.call({ type: 'setProjectSettings', agent: lead.id, script, review: true })
      await writers('lead', ['r1', 'r2'])
      for (const name of ['r1', 'r2']) expect((await merge('lead', name)).text).toContain("is waiting for the user's review")
      await waitUntil('both waiting', () => listed().filter((a) => a.pendingMerge).length === 2)
      const pending = listed().flatMap((a) => (a.pendingMerge ? [a.pendingMerge] : []))
      const approved = await Promise.all(pending.map(({ id, report }) => client.call({ type: 'review', merge: id, report: report.id, approve: true, feedback: '', rejected: [] })))
      expect(approved).toEqual([expect.stringMatching(/^Merged r\d: 1 commit/), expect.stringMatching(/^Merged r\d: 1 commit/)])
      expect(await files(lead.workingDirectory)).toEqual(['a.py', 'b.py', 'c.py', 'calc.py', 'mid.py', 'r1.py', 'r2.py', 'x.py', 'y.py'])
      for (const name of ['r1', 'r2']) expect(await gone(name)).toBe(true)
      expect(await git(lead.workingDirectory, ['status', '--porcelain'])).toBe('')
      await done()
    })

    it('gives a forked main agent its own session branch, and a forked writer its own branch, with the files at the message (T32)', async () => {
      const { base, lead, store, client, listed, ids, spawn, commit, submit, merge, control, done, messages, snapshotted } = await setup()
      const firstMessage = (agent: string) => messages(agent)[0]!
      const head = (folder: string) => git(folder, ['rev-parse', 'HEAD'])
      const first = await head(lead.workingDirectory)

      // A writer's first message, then a commit and an uncommitted file before its second, then a change after it.
      const writer = await spawn('lead', 'writer')
      const writerID = ids.get('writer')!
      await commit(writer, 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n', 'Add mul')
      await writeFile(join(writer, 'draft.txt'), 'not committed')
      await control('lead', 'send_to_agent', { agent_id: writerID, message: 'reply again' })
      await control('lead', 'wait_for_agent', { agent_id: writerID })
      await snapshotted(writerID)
      await writeFile(join(writer, 'calc.py'), 'later\n')

      // Forked at its first message: the commit it started from, and nothing that came after.
      const early = (await client.call({ type: 'fork', agent: writerID, message: firstMessage(writerID) })) as AgentInfo
      expect(await head(early.workingDirectory)).toBe(first)
      expect(existsSync(join(early.workingDirectory, 'draft.txt'))).toBe(false)
      expect(await readFile(join(early.workingDirectory, 'calc.py'), 'utf8')).not.toContain('mul')
      // Forked at its second: its commit, with the file it hadn't committed then, still uncommitted.
      const forked = (await client.call({ type: 'fork', agent: writerID, message: messages(writerID).at(-1) })) as AgentInfo
      expect(forked).toMatchObject({ name: 'writer (fork)', parent: lead.id, forkedFrom: writerID, branch: expect.stringMatching(/^husshuss\/writer-fork-/) })
      expect(forked.workingDirectory).not.toBe(writer)
      expect(await git(forked.workingDirectory, ['log', '-1', '--format=%s'])).toBe('Add mul')
      expect(await git(forked.workingDirectory, ['status', '--porcelain'])).toBe('?? draft.txt')
      expect(await readFile(join(forked.workingDirectory, 'calc.py'), 'utf8')).toContain('a * b')
      await git(writer, ['checkout', 'calc.py'])
      // Its parent merges it like any writer of its own, and the original is untouched.
      ids.set('writer (fork)', forked.id)
      await commit(forked.workingDirectory, 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return b * a\n', 'Swap')
      await submit('writer (fork)')
      expect((await merge('lead', 'writer (fork)')).text).toMatch(/^Merged writer \(fork\): 2 commits from husshuss\/writer-fork-\w+ into husshuss\/session-/)
      expect(await readFile(join(lead.workingDirectory, 'calc.py'), 'utf8')).toContain('b * a')
      expect(await readFile(join(writer, 'calc.py'), 'utf8')).toContain('a * b')

      // A forked main agent gets its own session branch, from the original's as it was at the message: here, with what was merged into it.
      // Wait for this turn's end, not an earlier one's: otherwise the fork below can land on an older message.
      const turns = () => store.entries(lead.id).filter((e) => e.event.type === 'turnFinished').length
      const finished = turns()
      await client.call({ type: 'send', agent: lead.id, text: 'reply hi' })
      await waitUntil('lead reply', () => turns() > finished)
      await snapshotted(lead.id)
      const leadFork = (await client.call({ type: 'fork', agent: lead.id, message: messages(lead.id).at(-1) })) as AgentInfo
      expect(leadFork).toMatchObject({ forkedFrom: lead.id, sessionBranch: expect.stringMatching(/^husshuss\/session-/) })
      expect(leadFork.parent).toBeUndefined()
      expect(leadFork.sessionBranch).not.toBe(lead.sessionBranch)
      expect(await head(leadFork.workingDirectory)).toBe(await head(lead.workingDirectory))
      // Its writers branch from its own session branch and merge into it, not into the original's.
      const before = await head(lead.workingDirectory)
      const sub = await control('lead (fork)', 'spawn_agent', { task: 'reply ok', name: 'side' })
      const side = /agent_id ([\w-]+)/.exec(sub.text)![1]!
      ids.set('side', side)
      await control('lead (fork)', 'wait_for_agent', { agent_id: side })
      const sideFolder = listed().find((a) => a.id === side)!.workingDirectory
      await writeFile(join(sideFolder, 'side.txt'), 'side\n')
      await git(sideFolder, ['add', 'side.txt'])
      await git(sideFolder, ['commit', '-q', '-m', 'Side'])
      await submit('side')
      expect((await merge('lead (fork)', 'side')).text).toContain(`into ${leadFork.sessionBranch}`)
      expect(existsSync(join(leadFork.workingDirectory, 'side.txt'))).toBe(true)
      expect(await head(lead.workingDirectory)).toBe(before)

      // A writer whose branch is gone forks from its parent's folder.
      await git(writer, ['clean', '-fq']) // its draft would keep the folder (T29)
      await submit('writer')
      await merge('lead', 'writer')
      expect(existsSync(writer)).toBe(false)
      // Its files at the message are still in git: the commit it started from.
      const merged = (await client.call({ type: 'fork', agent: writerID, message: firstMessage(writerID) })) as AgentInfo
      expect(await head(merged.workingDirectory)).toBe(first)
      // Without them (a message from before snapshots), a writer whose branch is gone forks from its parent's folder.
      const db = new DatabaseSync(join(base, 'husshuss.db'))
      db.prepare('DELETE FROM snapshot WHERE agent_id = ?').run(writerID)
      db.close()
      const late = (await client.call({ type: 'fork', agent: writerID, message: firstMessage(writerID) })) as AgentInfo
      expect(await head(late.workingDirectory)).toBe(await head(lead.workingDirectory))
      // Lineage comes back from the store.
      expect(store.agents().filter((a) => a.forkedFrom).map((a) => [a.name, a.forkedFrom])).toEqual([
        ['writer (fork)', writerID],
        ['writer (fork)', writerID],
        ['lead (fork)', lead.id],
        ['writer (fork)', writerID],
        ['writer (fork)', writerID],
      ])
      await done()
    })

    it("forks into the same worktree when asked, and keeps a fork's turns from the lead", async () => {
      const { lead, store, client, listed, ids, spawn, submit, merge, control, done, messages } = await setup()
      const writer = await spawn('lead', 'writer')
      const writerID = ids.get('writer')!
      await writeFile(join(writer, 'draft.txt'), 'draft\n')
      const same = (await client.call({ type: 'fork', agent: writerID, message: messages(writerID)[0], worktree: 'same' })) as AgentInfo
      expect(same).toMatchObject({ workingDirectory: writer, branch: listed().find((a) => a.id === writerID)!.branch, parent: lead.id, forkedFrom: writerID })
      expect(await readFile(join(writer, 'draft.txt'), 'utf8')).toBe('draft\n')

      // Its turns don't reach the lead, which didn't start it; a reply to the lead's own message does.
      // Only its own turn's reply ("forked") counts: under load the reply to the lead ("asked") can finish before the lead waits, and is then also sent to it as a message.
      const heard = () => store.entries(lead.id).some((e) => e.event.type === 'userMessage' && e.event.message.text.includes('writer (fork)') && e.event.message.text.includes('forked'))
      const turns = () => store.entries(same.id).filter((e) => e.event.type === 'turnFinished').length // its history has the original's
      const copied = turns()
      await client.call({ type: 'send', agent: same.id, text: 'reply forked' })
      await waitUntil('fork turn', () => turns() > copied)
      await control('lead', 'send_to_agent', { agent_id: same.id, message: 'reply asked' })
      expect((await control('lead', 'wait_for_agent', { agent_id: same.id })).text).toBe('asked')
      expect(heard()).toBe(false)

      // One branch, so merging it ends both; then there's no worktree left to share.
      await git(writer, ['add', 'draft.txt'])
      await git(writer, ['commit', '-q', '-m', 'Draft'])
      await submit('writer')
      expect((await merge('lead', 'writer')).text).toMatch(/^Merged writer: 1 commit .* and its branch and folder were removed\. writer \(fork\) shared its worktree, so stopped too\.$/)
      await waitUntil('both ended', () => listed().filter((a) => a.removed && a.status === 'done').length === 2)
      await expect(client.call({ type: 'fork', agent: writerID, message: messages(writerID)[0], worktree: 'same' })).rejects.toThrow("writer's branch was merged or discarded, so there's no worktree to share")
      expect(heard()).toBe(false)
      await done()
    })

    it('merges only into a branch the caller owns', async () => {
      const { lead, control, spawn, commit, submit, merge, done } = await setup()

      // A writer merges its own sub-agent into its branch. On a conflict its folder is left mid-merge.
      const writer = await spawn('lead', 'writer')
      const sub = await spawn('writer', 'sub')
      await commit(sub, 'def add(a, b):\n    return a+b\n', 'Tighten')
      await submit('sub')
      await commit(writer, 'def add(a, b):\n    return (a + b)\n', 'Parenthesize')
      const conflict = await merge('writer', 'sub')
      expect(conflict.text).toContain('Your folder is mid-merge. Resolve the conflicts, git add the files, and run git commit --no-edit')
      expect(await git(writer, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toBeTruthy()
      await writeFile(join(writer, 'calc.py'), 'def add(a, b):\n    return (a+b)\n')
      await git(writer, ['add', 'calc.py'])
      await git(writer, ['commit', '--no-edit'])
      expect(await git(writer, ['log', '-1', '--format=%s'])).toMatch(/^HussHuss: merge sub \(husshuss\/sub-\w+\)$/)
      expect(await git(lead.workingDirectory, ['log', '-1', '--format=%s'])).toBe('first') // the session branch didn't move

      // A reader owns no branch: it can't merge, and its writer is a scratch writer.
      await spawn('lead', 'reader', false)
      expect((await merge('lead', 'reader')).text).toBe('reader has no branch to merge: it is read-only')
      const scratch = await spawn('reader', 'scratch')
      await commit(scratch, 'def add(a, b):\n    return a + b  # checked\n', 'Check')
      await submit('scratch')
      expect((await merge('reader', 'scratch')).text).toBe("You're read-only, so you own no branch to merge into. Pass its report on in your result: the main agent decides whether to merge it.")
      // A writer merges only its direct sub-agents; the lead can merge any agent under it.
      expect((await merge('writer', 'scratch')).text).toMatch(/^no sub-agent /)
      expect((await merge('lead', 'scratch')).text).toMatch(/^Merged scratch: 1 commit/)
      expect(await readFile(join(lead.workingDirectory, 'calc.py'), 'utf8')).toContain('# checked')
      expect((await control('lead', 'merge_agent', { agent_id: 'nobody' })).text).toBe('no sub-agent nobody of yours')
      await done()
    })
  })

  it('asks before starting a chat where branches have nothing to start from, and sets git up when told to', async () => {
    const dir = await tempDir('agentd git')
    const base = await realpath(dir.path)
    const plain = join(base, 'plain')
    const fresh = join(base, 'fresh')
    await mkdir(plain)
    await git(base, ['init', '-q', '-b', 'main', fresh]) // a repository with no commits yet
    for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await git(fresh, ['config', ...setting])
    await writeFile(join(fresh, 'notes.txt'), 'hi\n')
    const store = Store.open(join(base, 'husshuss.db'))
    const agentd = new Agentd({ adapters: { fake: new FakeAgentAdapter() }, stamp: 's', onQuit: () => undefined, store, worktrees: new WorktreeManager(join(base, 'trees')) })
    await agentd.listen(join(base, 'ui.sock'))
    const client = await UiClient.connect(join(base, 'ui.sock'), { agents: () => undefined, backlog: () => undefined, entry: () => undefined, closed: () => undefined })
    const launch = (folder: string, git?: 'ask' | 'init') => client.call({ type: 'launch', kind: 'fake', name: 'chat', workingDirectory: folder, readOnly: true, git })

    for (const folder of [plain, fresh]) await expect(launch(folder, 'ask')).rejects.toMatchObject({ code: 'notGitRepo' })
    expect(((await launch(plain)) as AgentInfo).sessionBranch).toBeUndefined() // without git, as before
    const set = (await launch(fresh, 'init')) as AgentInfo
    expect(set.sessionBranch).toMatch(/^husshuss\/session-/)
    expect(await git(fresh, ['log', '--format=%s'])).toBe('Initial commit')
    expect(await readFile(join(set.workingDirectory, 'notes.txt'), 'utf8')).toBe('hi\n')
    expect(((await launch(fresh, 'ask')) as AgentInfo).sessionBranch).toBeDefined() // set up now: no question

    await agentd.stopAll()
    await agentd.close()
    client.close()
    store.close()
    await dir.remove()
  })

  it("runs the project's setup script in each new worktree before its agent starts", async () => {
    const dir = await tempDir('agentd setup')
    const base = await realpath(dir.path)
    const repo = join(base, 'repo')
    await git(base, ['init', '-q', '-b', 'main', repo])
    for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await git(repo, ['config', ...setting])
    await writeFile(join(repo, '.gitignore'), '.env\nsetup-ran.txt\n')
    await git(repo, ['add', '.gitignore'])
    await git(repo, ['commit', '-q', '-m', 'first'])
    await writeFile(join(repo, '.env'), 'SECRET=1\n') // untracked, so no worktree has it
    const tokens = new Map<string, string>()
    class TokenFake extends FakeAgentAdapter {
      override launch(config: LaunchConfig): Promise<AgentSession> {
        tokens.set(config.name, config.agentToken)
        return super.launch(config)
      }
    }
    const worktrees = new WorktreeManager(join(base, 'trees'))
    const store = Store.open(join(base, 'husshuss.db'))
    const agentd = new Agentd({ adapters: { fake: new TokenFake() }, stamp: 's', onQuit: () => undefined, store, worktrees })
    await agentd.listen(join(base, 'ui.sock'), join(base, 'control.sock'))
    const client = await UiClient.connect(join(base, 'ui.sock'), { agents: () => undefined, backlog: () => undefined, entry: () => undefined, closed: () => undefined })
    const control = (who: string, tool: string, args: Record<string, unknown>) => callControl(join(base, 'control.sock'), { token: tokens.get(who)!, tool, args })

    const lead = (await client.call({ type: 'launch', kind: 'fake', name: 'lead', workingDirectory: repo, readOnly: true })) as AgentInfo
    expect(await client.call({ type: 'projectSettings', agent: lead.id })).toEqual({ project: repo, script: '', review: false })
    expect(existsSync(join(lead.workingDirectory, '.env'))).toBe(false)
    const script = 'cp "$HUSSHUSS_PROJECT/.env" . && pwd > setup-ran.txt'
    await client.call({ type: 'setProjectSettings', agent: lead.id, script, review: false })
    expect(await client.call({ type: 'projectSettings', agent: lead.id })).toEqual({ project: repo, script, review: false })

    // A writer's worktree is set up before it starts, from your project folder.
    const spawned = await control('lead', 'spawn_agent', { task: 'reply ok', name: 'writer' })
    expect(spawned.isError).toBeFalsy()
    const writerDir = join(base, 'trees', 'repo', `writer-${/agent_id ([\w-]+)/.exec(spawned.text)![1]!.replaceAll('-', '').slice(0, 8)}`)
    expect(await readFile(join(writerDir, '.env'), 'utf8')).toBe('SECRET=1\n')
    expect((await readFile(join(writerDir, 'setup-ran.txt'), 'utf8')).trim()).toBe(writerDir)
    // So is a new chat's session worktree; the script is the project's, so every chat there gets it.
    const second = (await client.call({ type: 'launch', kind: 'fake', name: 'second', workingDirectory: repo, readOnly: true })) as AgentInfo
    expect(await readFile(join(second.workingDirectory, '.env'), 'utf8')).toBe('SECRET=1\n')
    expect(await client.call({ type: 'projectSettings', agent: second.id })).toEqual({ project: repo, script, review: false })
    // A reader gets no worktree, so nothing runs.
    expect((await control('lead', 'spawn_agent', { task: 'reply ok', name: 'reader', writes: false })).isError).toBeFalsy()

    // A failing script stops the start with the end of its output, and leaves no branch or worktree behind.
    await client.call({ type: 'setProjectSettings', agent: second.id, script: 'echo installing; echo "no such package" >&2; exit 3', review: false })
    const failed = await control('lead', 'spawn_agent', { task: 'reply ok', name: 'broken' })
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain("The project's setup script failed with exit code 3")
    expect(failed.text).toContain('installing\nno such package')
    expect(await git(repo, ['branch', '--list', 'husshuss/broken-*'])).toBe('')
    expect(existsSync(join(base, 'trees', 'repo')) && (await readdir(join(base, 'trees', 'repo'))).some((name) => name.startsWith('broken-'))).toBe(false)
    await expect(client.call({ type: 'launch', kind: 'fake', name: 'third', workingDirectory: repo, readOnly: true })).rejects.toThrow('exit code 3')
    expect(JSON.parse((await control('lead', 'list_agents', {})).text).map((a: { name: string }) => a.name)).toEqual(['writer', 'reader'])

    // An empty script clears it.
    await client.call({ type: 'setProjectSettings', agent: lead.id, script: '  \n', review: false })
    expect(await client.call({ type: 'projectSettings', agent: lead.id })).toEqual({ project: repo, script: '', review: false })

    await agentd.stopAll()
    await agentd.close()
    client.close()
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
    const control = (token: string, tool: string, args: Record<string, unknown> = {}) => callControl(join(dir.path, 'control.sock'), { token, tool, args })
    const store = Store.open(':memory:')
    const agentd = new Agentd({ adapters: { fake: new TokenFake(queuedCapabilities, control) }, stamp: 's', onQuit: () => undefined, store })
    await agentd.listen(join(dir.path, 'ui.sock'), join(dir.path, 'control.sock'))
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
    expect(JSON.parse((await control(token, 'list_agents')).text)).toEqual([{ agent_id: kid, name: 'kid', kind: 'fake', status: 'idle', parent_id: lead.id, writes: true }])
    // Only descendants are reachable: the child can't wait on its parent.
    expect(await control(tokens.get('kid')!, 'wait_for_agent', { agent_id: lead.id })).toMatchObject({ isError: true })

    // Nobody waiting: the result reaches the parent as a message.
    await control(token, 'spawn_agent', { task: 'reply second result' })
    const delivered = (e: Entry) => e.event.type === 'userMessage' && e.event.message.author === 'system' && e.event.message.text.includes('second result')
    await waitUntil('result message to the parent', () => entries.some(delivered))
    expect(tokens.has('lead-2')).toBe(true) // the default name
    expect(await control(token, 'spawn_agent', { task: 'x', agent_type: 'codex' })).toEqual({ text: 'agent_type must be one of: fake', isError: true }) // not installed

    // The folder isn't in git, so writers share it, one at a time (T29). Readers don't count.
    const slow = /agent_id ([\w-]+)/.exec((await control(token, 'spawn_agent', { task: 'slow', name: 'slowpoke' })).text)![1]!
    expect((await control(token, 'spawn_agent', { task: 'reply x' })).text).toMatch(/^slowpoke is writing in .+ only one works there at a time/)
    const reader = /agent_id ([\w-]+)/.exec((await control(token, 'spawn_agent', { task: 'reply x', writes: false })).text)![1]!
    await control(token, 'wait_for_agent', { agent_id: reader })
    await control(token, 'wait_for_agent', { agent_id: slow })

    // Mid-turn, results wait for the turn to end, and one picked up by wait_for_agent isn't sent again.
    await client.call({ type: 'send', agent: lead.id, text: 'question' })
    await waitUntil('lead asks', () => lists.at(-1)?.find((a) => a.id === lead.id)?.status === 'waitingInput')
    const spawn = async (task: string) => /agent_id ([\w-]+)/.exec((await control(token, 'spawn_agent', { task, writes: false })).text)![1]!
    const [alpha, beta] = [await spawn('reply alpha'), await spawn('reply beta')]
    await waitUntil('both finish', () => [alpha, beta].every((id) => lists.at(-1)?.find((a) => a.id === id)?.status === 'idle'))
    expect(await control(token, 'wait_for_agent', { agent_id: alpha })).toEqual({ text: 'alpha' })
    expect(entries.some((e) => e.event.type === 'userMessage' && e.event.message.text.includes('beta'))).toBe(false)
    const question = [...entries].reverse().find((e) => e.event.type === 'request')!.event as { request: UserRequest }
    await client.call({ type: 'respond', agent: lead.id, request: question.request.id, answer: { type: 'answers', answers: ['red'] } })
    const system = (e: Entry) => e.event.type === 'userMessage' && e.event.message.author === 'system' && e.event.message.text.includes('beta')
    await waitUntil('held result after the turn', () => entries.some(system))
    expect(entries.some((e) => e.event.type === 'userMessage' && e.event.message.text.includes('alpha'))).toBe(false)

    // A completion report is stored, and reaches the parent instead of the worker's last message.
    expect(await control(token, 'submit_work', { goal: 'g', approach: 'a', assumptions: [] })).toMatchObject({ isError: true }) // a main agent has no parent
    expect(await control(tokens.get('kid')!, 'submit_work', { goal: 'g', approach: 'a', assumptions: 'none' })).toEqual({
      text: 'assumptions must be a list of strings, one per decision, or [] for none',
      isError: true,
    })
    expect(await control(tokens.get('kid')!, 'submit_work', { goal: ' ', approach: 'a', assumptions: [] })).toMatchObject({ isError: true })
    const report = { goal: 'Add mul', approach: 'Added mul to calc.py', assumptions: ['Integers only', 'None'] }
    const worker = await spawn(`call submit_work ${JSON.stringify(report)}`)
    expect(await control(token, 'wait_for_agent', { agent_id: worker })).toEqual({
      text: 'Completion report\nGoal: Add mul\nApproach: Added mul to calc.py\nAssumptions:\n- Integers only',
    })
    expect(store.report(worker)).toMatchObject({ goal: 'Add mul', approach: 'Added mul to calc.py', assumptions: [{ text: 'Integers only' }] })
    expect(store.report(kid)).toBeUndefined() // its calls were refused

    await agentd.stopAll()
    await agentd.close()
    client.close()
    await dir.remove()
  })
})
