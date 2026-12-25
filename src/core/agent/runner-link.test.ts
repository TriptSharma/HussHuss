import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { HubLink } from '../../runner/hub-link'
import { waitUntil } from '../../test/helpers'
import type { TmuxServer } from '../tmux/server'
import type { AgentEvent, UserRequest } from './interface'
import { type RunnerCommand, RunnerHub, RunnerSession, connectHub, reattachRunner } from './runner-link'

const path = join(tmpdir(), `husshuss-${randomUUID().slice(0, 8)}.sock`)
const tmux = { killWindow: async () => undefined } as unknown as TmuxServer
const hubs: RunnerHub[] = []
const listen = async () => {
  const hub = new RunnerHub(path)
  await hub.listen()
  hubs.push(hub)
  return hub
}
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.close()
})

function collect(session: RunnerSession): AgentEvent[] {
  const events: AgentEvent[] = []
  void (async () => {
    for await (const event of session.events) events.push(event)
  })()
  return events
}

const request: UserRequest = { id: 'r1', kind: { type: 'permission', tool: 'Bash', summary: 'ls', inputJSON: '{}' } }

it('hands the token to a starting runner, and reattaches it after agentd restarts', async () => {
  const commands: RunnerCommand[] = []
  const notices: string[] = []
  let hub = await listen()
  const linked = hub.expect('a1', { token: 'secret', history: [{ type: 'turnStarted' }] })
  const runner = new HubLink(path, 'a1', (command) => commands.push(command), (notice) => notices.push(notice), 20)
  expect(await runner.open()).toEqual({ token: 'secret', history: [{ type: 'turnStarted' }] })

  const first = new RunnerSession({ kind: 'claude-code', id: 's1' }, new Set(), async () => undefined)
  const link = await linked
  first.attach(link)
  const before = collect(first)
  runner.send({ type: 'request', request })
  await first.send({ text: 'hi', author: 'user' })
  await waitUntil('event and command', () => before.length === 1 && commands.length === 1)

  // agentd dies: its sockets go. The runner keeps its events until a new agentd takes it back.
  link.socket.destroy()
  await hub.close()
  await waitUntil('runner notices', () => notices.includes('lost the app connection; reconnecting…'))
  runner.send({ type: 'turnStarted' })
  hub = await listen()
  await expect(connectHub(path, 'nobody', () => undefined)).rejects.toThrow() // a runner agentd doesn't know is turned away

  const second = reattachRunner(hub, tmux, 'a1', '@1', { kind: 'claude-code', id: 's1' }, new Set(), [request])
  await second.send({ text: 'queued before the runner is back', author: 'user' })
  const after = collect(second)
  await waitUntil('reconnected', () => notices.includes('reconnected to the app'))
  await waitUntil('buffered event', () => after.length === 1)
  expect(after).toEqual([{ type: 'turnStarted' }])
  await second.respond('r1', { type: 'allow' }) // the request it had open before the restart
  await waitUntil('commands', () => commands.length === 3)
  expect(commands.slice(1)).toEqual([
    { type: 'send', message: { text: 'queued before the runner is back', author: 'user' } },
    { type: 'respond', id: 'r1', answer: { type: 'allow' } },
  ])
  await runner.end()
})

it("counts a runner that doesn't come back as crashed", async () => {
  const hub = await listen()
  const session = reattachRunner(hub, tmux, 'ghost', '@2', { kind: 'codex', id: 't1' }, new Set(), [], 50)
  const events = collect(session)
  await waitUntil('ended', () => events.length === 1)
  expect(events).toEqual([{ type: 'ended', end: { type: 'crashed', message: 'The agent runner did not reconnect after agentd restarted.' } }])
})

it('carries text with Unicode line separators in one piece, both ways', async () => {
  const commands: RunnerCommand[] = []
  const hub = await listen()
  const linked = hub.expect('a2')
  const runner = new HubLink(path, 'a2', (command) => commands.push(command), () => undefined, 20)
  await runner.open()
  const session = new RunnerSession({ kind: 'claude-code', id: 's2' }, new Set(), async () => undefined)
  session.attach(await linked)
  const events = collect(session)
  // A file that tests JSON's line separators: before, the hub got it in pieces and the link dropped.
  const content = 'assert parse(\'"\u2028\u2029"\') == "\u2028\u2029"'
  runner.send({ type: 'toolCallStarted', call: { id: 'c1', name: 'Write', summary: 'test_json.py', inputJSON: JSON.stringify({ content }) } })
  runner.send({ type: 'turnStarted' })
  await session.send({ text: 'say \u2028 back', author: 'user' })
  await waitUntil('both events and the command', () => events.length === 2 && commands.length === 1)
  expect(events[0]).toMatchObject({ call: { inputJSON: JSON.stringify({ content }) } })
  expect(commands[0]).toMatchObject({ message: { text: 'say \u2028 back' } })
  await runner.end()
})

it('turns away a runner that speaks another runner protocol, and takes one from before I5 that sends none (I5)', async () => {
  const hub = await listen()
  const { createConnection } = await import('node:net')
  const hello = (line: object) =>
    new Promise<string>((resolve) => {
      const socket = createConnection(path, () => socket.write(JSON.stringify(line) + '\n'))
      let got = ''
      socket.on('data', (chunk) => (got += chunk.toString()))
      socket.on('close', () => resolve(got))
      setTimeout(() => (socket.destroy(), resolve(got)), 500).unref()
    })
  hub.expect('new', { token: 't-new' })
  expect(await hello({ hello: 'new', protocol: 99 })).toBe('') // closed without the token
  hub.expect('old', { token: 't-old' })
  expect(await hello({ hello: 'old' })).toContain('t-old') // no version: protocol 1, today's
})

it("passes a picked model on, unless the runner is from a build that doesn't know it (T69)", async () => {
  const hub = await listen()
  const commands: RunnerCommand[] = []
  const linked = hub.expect('a1')
  const runner = new HubLink(path, 'a1', (command) => commands.push(command), () => undefined, 20)
  await runner.open()
  const session = new RunnerSession({ kind: 'claude-code', id: 's1' }, new Set(), async () => undefined)
  session.attach(await linked)
  await session.configure('opus', 'max')
  await waitUntil('the command', () => commands.length === 1)
  expect(commands).toEqual([{ type: 'configure', model: 'opus', effort: 'max' }])

  const older = hub.expect('a2')
  const socket = connect(path, () => socket.write('{"hello":"a2","protocol":1}\n'))
  const old = new RunnerSession({ kind: 'claude-code', id: 's2' }, new Set(), async () => undefined)
  old.attach(await older)
  await expect(old.configure('opus')).rejects.toMatchObject({ code: 'notSupported' })
  socket.destroy()
  await runner.end()
})
