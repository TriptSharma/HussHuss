import { describe, expect, it } from 'vitest'
import type { AgentEvent, Answer, RequestID, RequestKind } from '../core/agent/interface'
import type { CliProtocol } from '../core/agent/runner-link'
import { LineEditor } from './line-editor'
import { paneAnswer } from './pane'
import { Runner } from './runner'

/** A CLI protocol whose stdout lines are AgentEvent JSON. */
class EchoProtocol implements CliProtocol {
  read = (line: string) => [JSON.parse(line) as AgentEvent]
  user = (text: string) => `user:${text}`
  answer = (id: RequestID, answer: Answer) => `answer:${id}:${answer.type}`
  interrupt = () => 'interrupt'
  configure = (model: string, effort?: string) => `configure:${model}:${effort}`
}

/** A CLI that reads messages mid-turn, like Claude Code. */
class SteerProtocol extends EchoProtocol {
  steer = (text: string) => `steer:${text}`
}

function setup(protocol: CliProtocol = new EchoProtocol()) {
  const toCli: string[] = []
  const events: AgentEvent[] = []
  const runner = new Runner(protocol, (t) => toCli.push(t), (e) => events.push(e))
  const cli = (event: AgentEvent) => runner.cliLine(JSON.stringify(event))
  return { runner, toCli, events, cli }
}

const permission = { id: 'r1', kind: { type: 'permission', tool: 'Bash', summary: 'ls', inputJSON: '{}' } } as const
const done: AgentEvent = { type: 'turnFinished', outcome: { type: 'completed' } }

describe('Runner', () => {
  it('runs one turn at a time and queues the rest', () => {
    const { runner, toCli, events, cli } = setup()
    runner.send({ text: 'one', author: 'user' })
    runner.send({ text: 'two', author: 'user' })
    expect(toCli).toEqual(['user:one'])
    cli(done)
    expect(toCli).toEqual(['user:one', 'user:two'])
    expect(events.map((e) => e.type)).toEqual(['userMessage', 'turnStarted', 'turnFinished', 'userMessage', 'turnStarted'])
  })

  it('sends your message mid-turn with its note, when the CLI can read it then (T59)', () => {
    const { runner, toCli, events, cli } = setup(new SteerProtocol())
    runner.send({ text: 'one', author: 'user', steer: 'note:one' }) // idle: a turn of its own, without the note
    runner.send({ text: 'two', author: 'user', steer: 'note:two' })
    runner.send({ text: 'three', author: 'parent' }) // no note: waits for the turn to end
    expect(toCli).toEqual(['user:one', 'steer:note:two'])
    expect(events).toEqual([
      { type: 'userMessage', message: { text: 'one', author: 'user' } },
      { type: 'turnStarted' },
      { type: 'userMessage', message: { text: 'two', author: 'user', midTurn: true } },
    ])
    cli(done)
    expect(toCli.at(-1)).toBe('user:three')
  })

  it("gives the CLI a message's prompt but shows its text, and passes on a picked model at any time (T69)", () => {
    const { runner, toCli, events, cli } = setup(new EchoProtocol())
    runner.send({ text: 'one', author: 'user', prompt: 'history, then one' })
    runner.configure('opus', 'max')
    expect(toCli).toEqual(['user:history, then one', 'configure:opus:max'])
    expect(events[0]).toEqual({ type: 'userMessage', message: { text: 'one', author: 'user' } })
    cli(done)
    runner.stop()
    runner.configure('haiku')
    expect(toCli).toHaveLength(2)
  })

  it('takes a turn the CLI starts on its own, for a message it read too late, as a turn (T59)', () => {
    const { runner, events, cli } = setup(new SteerProtocol())
    runner.send({ text: 'one', author: 'user' })
    runner.send({ text: 'two', author: 'user', steer: 'note:two' })
    cli(done)
    cli({ type: 'messageStarted', id: 'm2' })
    expect(events.slice(-2)).toEqual([{ type: 'turnStarted' }, { type: 'messageStarted', id: 'm2' }])
    expect(runner.isTurnRunning).toBe(true)
  })

  it('queues mid-turn messages for a CLI that reads none then', () => {
    const { runner, toCli } = setup()
    runner.send({ text: 'one', author: 'user' })
    runner.send({ text: 'two', author: 'user', steer: 'note:two' })
    expect(toCli).toEqual(['user:one'])
  })

  it('answers a request once, from whichever side is first', () => {
    const { runner, toCli, events, cli } = setup()
    runner.send({ text: 'go', author: 'user' })
    cli({ type: 'request', request: permission })
    expect(runner.firstRequest).toEqual(permission)
    expect(runner.respond('r1', { type: 'allow' })).toBe(true)
    expect(runner.respond('r1', { type: 'deny' })).toBe(false)
    expect(toCli).toEqual(['user:go', 'answer:r1:allow'])
    expect(events.filter((e) => e.type === 'requestResolved')).toHaveLength(1)
  })

  it('withdraws open requests on interrupt, and does nothing when idle', () => {
    const { runner, toCli, events, cli } = setup()
    expect(runner.interrupt()).toBe(false)
    runner.send({ text: 'go', author: 'user' })
    cli({ type: 'request', request: permission })
    expect(runner.interrupt()).toBe(true)
    cli({ type: 'requestResolved', id: 'r1' }) // the CLI cancelling it too: reported once
    expect(toCli).toEqual(['user:go', 'interrupt'])
    expect(events.filter((e) => e.type === 'requestResolved')).toEqual([{ type: 'requestResolved', id: 'r1' }])
    expect(runner.respond('r1', { type: 'allow' })).toBe(false)
  })

  it('ends stopped on stop, crashed otherwise', () => {
    const a = setup()
    a.runner.send({ text: 'go', author: 'user' })
    a.runner.exited(1, 'bad flag\n')
    expect(a.events.slice(-2)).toEqual([
      { type: 'turnFinished', outcome: { type: 'failed', message: 'The agent exited.' } },
      { type: 'ended', end: { type: 'crashed', exitStatus: 1, message: 'bad flag' } },
    ])
    const b = setup()
    b.runner.stop()
    b.runner.exited(0, '')
    expect(b.events).toEqual([{ type: 'ended', end: { type: 'stopped' } }])
  })
})

// Every way a message could reach a CLI that has exited, or is exiting: none may be written or reported as sent.
describe('Runner, when the CLI exits or stops', () => {
  const user = (text: string) => ({ text, author: 'user' as const })
  const types = (events: AgentEvent[]) => events.map((e) => e.type)

  it('drops messages queued when it crashes mid-turn', () => {
    const { runner, toCli, events } = setup()
    runner.send(user('one'))
    runner.send(user('two'))
    runner.exited(1, 'boom')
    expect(toCli).toEqual(['user:one'])
    expect(types(events)).toEqual(['userMessage', 'turnStarted', 'turnFinished', 'ended'])
  })

  it('drops messages sent after it exited: from the app before it saw `ended`, or typed in the pane', () => {
    const { runner, toCli, events } = setup()
    runner.exited(0, '')
    runner.send(user('late'))
    expect(toCli).toEqual([])
    expect(types(events)).toEqual(['ended'])
  })

  it('ignores answers and interrupts after it exited', () => {
    const { runner, toCli, cli } = setup()
    runner.send(user('go'))
    cli({ type: 'request', request: permission })
    runner.exited(null, '')
    expect(runner.respond('r1', { type: 'allow' })).toBe(false)
    expect(runner.interrupt()).toBe(false)
    expect(toCli).toEqual(['user:go'])
  })

  it('reports a message written just before an unnoticed exit as a failed turn', () => {
    const { runner, toCli, events, cli } = setup()
    runner.send(user('one'))
    runner.send(user('two'))
    cli(done) // the CLI finished turn one and died; its exit isn't seen yet, so turn two starts
    runner.exited(1, '')
    expect(toCli).toEqual(['user:one', 'user:two'])
    expect(events.slice(-2)).toEqual([
      { type: 'turnFinished', outcome: { type: 'failed', message: 'The agent exited.' } },
      { type: 'ended', end: { type: 'crashed', exitStatus: 1, message: 'The agent exited.' } },
    ])
  })

  it('sends nothing after stop, even when the running turn then ends', () => {
    const { runner, toCli, events, cli } = setup()
    runner.send(user('one'))
    runner.send(user('two'))
    runner.stop()
    runner.send(user('three'))
    cli(done)
    runner.exited(0, '')
    expect(toCli).toEqual(['user:one'])
    expect(types(events)).toEqual(['userMessage', 'turnStarted', 'turnFinished', 'ended'])
    expect(events.at(-1)).toEqual({ type: 'ended', end: { type: 'stopped' } })
  })

  it('still sends the queued message after an interrupted turn', () => {
    const { runner, toCli, cli } = setup()
    runner.send(user('one'))
    runner.send(user('two'))
    cli({ type: 'messageStarted', id: 'm1' })
    runner.interrupt()
    cli({ type: 'turnFinished', outcome: { type: 'interrupted' } })
    expect(toCli).toEqual(['user:one', 'interrupt', 'user:two'])
  })

  it("holds a Stop until the CLI's first line for the turn, and drops it if the turn ends first (T48)", () => {
    const { runner, toCli, cli } = setup()
    runner.send(user('one'))
    expect(runner.interrupt()).toBe(true)
    expect(toCli).toEqual(['user:one']) // the CLI hasn't started the turn: it would drop the Stop
    cli({ type: 'messageStarted', id: 'm1' })
    expect(toCli).toEqual(['user:one', 'interrupt'])
    cli({ type: 'turnFinished', outcome: { type: 'interrupted' } })

    runner.send(user('two'))
    runner.send(user('three'))
    runner.interrupt()
    cli({ type: 'turnFinished', outcome: { type: 'failed', message: 'x' } }) // ended before it began: not sent into 'three'
    cli({ type: 'messageStarted', id: 'm3' })
    expect(toCli).toEqual(['user:one', 'interrupt', 'user:two', 'user:three'])
  })

  it('sends a Stop at once to a CLI that takes it at any time (agy, G3)', () => {
    const { runner, toCli } = setup(Object.assign(new EchoProtocol(), { interruptsAnyTime: true }))
    runner.send(user('one'))
    expect(runner.interrupt()).toBe(true)
    expect(toCli).toEqual(['user:one', 'interrupt'])
  })
})

describe('paneAnswer', () => {
  it('reads a typed line as the answer', () => {
    expect(paneAnswer(permission.kind, 'y')).toEqual({ type: 'allow' })
    expect(paneAnswer(permission.kind, "n, don't push")).toEqual({ type: 'deny', reason: "n, don't push" })
    const question: RequestKind = { type: 'question', questions: [{ text: 'Which?', options: [{ label: 'red' }, { label: 'blue' }], multiSelect: false }] }
    expect(paneAnswer(question, '2')).toEqual({ type: 'answers', answers: ['blue'] })
    expect(paneAnswer(question, 'green')).toEqual({ type: 'answers', answers: ['green'] })
    expect(paneAnswer({ type: 'plan', plan: 'p' }, 'yes')).toEqual({ type: 'approvePlan' })
    expect(paneAnswer({ type: 'plan', plan: 'p' }, 'shorter')).toEqual({ type: 'requestChanges', feedback: 'shorter' })
  })
})

describe('LineEditor', () => {
  const bytes = (s: string) => new TextEncoder().encode(s)

  it('keeps a bracketed paste whole, even split across reads', () => {
    const sent: string[] = []
    const editor = new LineEditor((text) => sent.push(text), () => undefined)
    const paste = 'line 1\r\nline 2 é🙂'
    const all = bytes(`say: \x1b[200~${paste}\x1b[201~`)
    for (let i = 0; i < all.length; i += 3) editor.feed(all.slice(i, i + 3)) // splits escapes and UTF-8
    expect(editor.display).toBe('say: [pasted 17 chars, 2 lines]')
    editor.feed(bytes('\r'))
    expect(sent).toEqual(['say: line 1\nline 2 é🙂'])
  })

  it('edits: Backspace removes a paste whole, Ctrl-U clears, arrows are ignored, Ctrl-C interrupts', () => {
    let interrupts = 0
    const editor = new LineEditor(() => undefined, () => interrupts++)
    editor.feed(bytes('ab🙂\x7f\x1b[A\x1b[200~xyz\x1b[201~'))
    expect(editor.text).toBe('abxyz')
    editor.feed(bytes('\x7f'))
    expect(editor.text).toBe('ab')
    editor.feed(bytes('\x15\x03'))
    expect(editor.text).toBe('')
    expect(interrupts).toBe(1)
  })
})
