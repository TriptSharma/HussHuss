import { describe, expect, it } from 'vitest'
import type { AgentEvent, AgentStatus } from '../core/agent/interface'
import type { Entry } from '../preload/api'
import { diffLineKind, diffLines, diffStats } from './diff'
import { type Item, type Transcript, answerSummary, duration, emptyTranscript, groupSteps, reduce, spentLine, tokens } from './transcript'

const entry = (event: AgentEvent, status: AgentStatus = 'running'): Entry => ({ event, status })
const play = (events: AgentEvent[], from: Transcript = emptyTranscript) =>
  events.reduce((t, event) => reduce(t, { entry: entry(event) }), from)

const call = { id: 'c1', name: 'Write', summary: 'note.txt', inputJSON: '{"file_path":"note.txt"}' }
const diff = { path: 'note.txt', unified: '@@ -0,0 +1 @@\n+hi\n' }

describe('transcript', () => {
  it('replays command start time and closes on the result without counting a model call', () => {
    const running = reduce(emptyTranscript, { backlog: [
      entry({ type: 'turnStarted' }),
      { ...entry({ type: 'toolCallStarted', call: { ...call, name: 'Bash' } }), at: 1234 },
    ] })
    expect(running.items).toMatchObject([{ open: true, startedAt: 1234 }])
    const done = play([{ type: 'toolCallFinished', id: call.id, result: { isError: false, output: 'ok' } }], running)
    expect(done.items).toMatchObject([{ open: false }])
    expect(done.turn?.calls).toBe(0)
  })

  it('keeps command previews local to their own approval row', () => {
    const request = { id: 'cmd', kind: { type: 'permission' as const, tool: 'run_command', summary: 'Shell', inputJSON: '{}' } }
    const before = play([{ type: 'turnStarted' }, { type: 'request', request }, { type: 'requestResolved', id: request.id }])
    const live = reduce(before, { commandOutput: { id: request.id, output: 'working' } })
    expect(live.items).toMatchObject([{ output: 'working' }])
    expect(live.turn).toBe(before.turn)
    expect(reduce(live, { commandOutput: { id: request.id, output: '' } }).items).toMatchObject([{ output: '' }])
  })

  it('streams text deltas into one message', () => {
    const t = play([
      { type: 'userMessage', message: { text: 'reply hi there', author: 'user' } },
      { type: 'turnStarted' },
      { type: 'messageStarted', id: 'm1' },
      { type: 'textDelta', id: 'm1', text: 'hi ' },
      { type: 'textDelta', id: 'm1', text: 'there' },
    ])
    expect(t.items).toMatchObject([
      { kind: 'user', message: { text: 'reply hi there' } },
      { kind: 'text', key: 'm1', text: 'hi there', open: true },
    ])
    const done = play([{ type: 'messageFinished', id: 'm1' }], t)
    expect(done.items[1]).toMatchObject({ open: false, text: 'hi there' })
  })

  it('marks the message a completed turn ends with, where a turn-end-only agent can fork (T30)', () => {
    const turn = (id: string, ending: AgentEvent): AgentEvent[] => [
      { type: 'turnStarted' },
      { type: 'messageStarted', id: `${id}a` },
      { type: 'messageFinished', id: `${id}a` },
      { type: 'toolCallStarted', call: { ...call, id } },
      { type: 'toolCallFinished', id, result: { isError: false, output: '' } },
      { type: 'messageStarted', id: `${id}b` },
      { type: 'messageFinished', id: `${id}b` },
      ending,
    ]
    const t = play([...turn('1', { type: 'turnFinished', outcome: { type: 'completed' } }), ...turn('2', { type: 'turnFinished', outcome: { type: 'interrupted' } })])
    const ends = t.items.filter((item) => item.kind === 'text').map((item) => [item.key, item.endsTurn ?? false])
    expect(ends).toEqual([['1a', false], ['1b', true], ['2a', false], ['2b', false]])
  })

  it('starts a message for a delta that arrives without messageStarted', () => {
    expect(play([{ type: 'textDelta', id: 'm1', text: 'x' }]).items).toMatchObject([{ kind: 'text', text: 'x', open: true }])
  })

  it('pairs a tool result and its diff with the call', () => {
    const t = play([
      { type: 'toolCallStarted', call },
      { type: 'toolCallFinished', id: 'c1', result: { isError: false, output: '', diff } },
    ])
    expect(t.items).toEqual([{ kind: 'tool', key: 'c1', call, result: { isError: false, output: '', diff }, open: false }])
  })

  it('closes a request when it is resolved', () => {
    const request = { id: 'r1', kind: { type: 'permission' as const, tool: 'Write', summary: 'note.txt', inputJSON: '{}' } }
    const open = play([{ type: 'request', request }])
    expect(open.items).toMatchObject([{ kind: 'request', open: true }])
    expect(play([{ type: 'requestResolved', id: 'r1' }], open).items).toMatchObject([{ kind: 'request', open: false }])
    const answered = reduce(open, { entry: { event: { type: 'requestResolved', id: 'r1' }, status: 'running', answer: { type: 'deny', reason: 'no' } } })
    expect(answered.items).toMatchObject([{ kind: 'request', open: false, answer: { type: 'deny', reason: 'no' } }])
  })

  it('summarises how a request was answered', () => {
    const questions = [
      { text: 'Colour?', options: [], multiSelect: false },
      { text: 'Size?', options: [], multiSelect: false },
    ]
    const permission = { type: 'permission' as const, tool: 'Bash', summary: 'ls', inputJSON: '{}' }
    expect(answerSummary({ type: 'permission', tool: 'run_command', managedCommand: true, summary: '', inputJSON: '{}' }, { type: 'allow', network: true })).toBe('Allowed once with network')
    expect(answerSummary(permission, undefined)).toBe('Closed')
    expect(answerSummary(permission, { type: 'deny' })).toBe('Denied')
    expect(answerSummary({ type: 'question', questions: questions.slice(0, 1) }, { type: 'answers', answers: ['red, blue'] })).toBe('red, blue')
    expect(answerSummary({ type: 'question', questions }, { type: 'answers', answers: ['red', 'L'] })).toBe('Colour? red · Size? L')
    expect(answerSummary({ type: 'plan', plan: '' }, { type: 'requestChanges', feedback: 'smaller' })).toBe('Changes requested: smaller')
  })

  it('closes streaming items and notes an interrupt', () => {
    const t = play([
      { type: 'messageStarted', id: 'm1' },
      { type: 'textDelta', id: 'm1', text: '1 2' },
      { type: 'toolCallStarted', call },
      { type: 'turnFinished', outcome: { type: 'interrupted' } },
    ])
    expect(t.items).toMatchObject([
      { kind: 'text', open: false },
      { kind: 'tool', open: false },
      { kind: 'notice', text: 'Interrupted', error: false },
    ])
  })

  it('shows failures and crashes as errors, and a clean turn end as nothing', () => {
    expect(play([{ type: 'turnFinished', outcome: { type: 'completed' } }]).items).toEqual([])
    const t = play([
      { type: 'turnFinished', outcome: { type: 'failed', message: 'boom' } },
      { type: 'ended', end: { type: 'crashed', message: 'exit 1' } },
    ])
    expect(t.items).toMatchObject([
      { kind: 'notice', text: 'Turn failed: boom', error: true },
      { kind: 'notice', text: 'Agent crashed: exit 1', error: true },
    ])
    expect(new Set(t.items.map((item) => item.key)).size).toBe(2)
  })

  it("adds up a turn's model calls into one line after it (T61)", () => {
    const at = (event: AgentEvent, ms: number): Entry => ({ event, status: 'running', at: ms })
    const call = (input: number, output: number): AgentEvent => ({ type: 'usage', usage: { input, cachedInput: input / 2, output }, ms: 2000 })
    const done: AgentEvent = { type: 'turnFinished', outcome: { type: 'completed' } }
    const t = [at({ type: 'turnStarted' }, 1000), at(call(12000, 300), 3000), at(call(14000, 900), 9000), at(done, 73000)].reduce((s, entry) => reduce(s, { entry }), emptyTranscript)
    const stats = t.items.at(-1)
    expect(stats).toMatchObject({ kind: 'stats', key: 's0', spent: { input: 26000, cachedInput: 13000, output: 1200, calls: 2, ms: 4000 }, wall: 72000 })
    expect(spentLine((stats as Extract<Item, { kind: 'stats' }>).spent, 72000).line).toBe('26.0k tokens in · 1.2k out · 2 calls · 1m 12s')
    // A turn with only the CLI's total (Codex, chats from before T61) still gets a line; one with neither gets none.
    expect(play([{ type: 'turnStarted' }, { ...done, usage: { input: 900, cachedInput: 0, output: 30 } }]).items.at(-1)).toMatchObject({ kind: 'stats', spent: { input: 900, calls: 0 } })
    expect(play([{ type: 'turnStarted' }, done]).items).toEqual([])
    expect([tokens(830), tokens(12_400), tokens(1_200_000), duration(12_000), duration(65_000)]).toEqual(['830', '12.4k', '1.2M', '12s', '1m 05s'])
  })

  it('keeps each model call of a turn with what the model did in it (T61)', () => {
    const t = play([
      { type: 'turnStarted' },
      { type: 'toolCallStarted', call: { id: 'c1', name: 'Bash', summary: 'ls', inputJSON: '{}' } },
      { type: 'usage', usage: { input: 15763, cachedInput: 11497, output: 97 }, ms: 2061, model: 'claude-x' },
      { type: 'toolCallFinished', id: 'c1', result: { output: 'calc.py', isError: false } },
      { type: 'textDelta', id: 'm1', text: 'Done.' },
      { type: 'toolCallStarted', call: { id: 'c2', name: 'mcp__husshuss__spawn_agent', summary: 'helper', inputJSON: '{}' } },
      { type: 'usage', usage: { input: 16179, cachedInput: 15761, output: 494 }, ms: 4372 },
      { type: 'turnFinished', outcome: { type: 'completed' } },
    ])
    expect((t.items.at(-1) as Extract<Item, { kind: 'stats' }>).calls).toEqual([
      { usage: { input: 15763, cachedInput: 11497, output: 97 }, ms: 2061, model: 'claude-x', did: ['Bash ls'] },
      { usage: { input: 16179, cachedInput: 15761, output: 494 }, ms: 4372, did: ['wrote 5 characters', 'spawn_agent helper'] },
    ])
  })

  it('takes the status from each entry and rebuilds from a backlog', () => {
    const backlog = [entry({ type: 'userMessage', message: { text: 'a', author: 'user' } }), entry({ type: 'turnStarted' }, 'running')]
    const stale = play([{ type: 'messageStarted', id: 'old' }])
    expect(reduce(stale, { backlog })).toMatchObject({ items: [{ kind: 'user', key: 'u0', message: { text: 'a', author: 'user' } }], status: 'running' })
    expect(reduce(stale, { entry: entry({ type: 'turnFinished', outcome: { type: 'completed' } }, 'idle') }).status).toBe('idle')
  })

  it('adds local errors as notices', () => {
    expect(reduce(emptyTranscript, { error: 'sessionEnded' }).items).toMatchObject([{ kind: 'notice', text: 'sessionEnded', error: true }])
  })
})

describe('diff', () => {
  it('classifies unified diff lines and counts changes', () => {
    const unified = '--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n+more\n\\ No newline at end of file\n'
    expect(diffLines(unified).map(diffLineKind)).toEqual(['meta', 'meta', 'hunk', 'context', 'removed', 'added', 'added', 'meta'])
    // git diff's own file headers, as the review queue shows them
    expect(['diff --git a/x b/x', 'index 1a2b..3c4d 100644', 'new file mode 100644', ' x'].map(diffLineKind)).toEqual(['meta', 'meta', 'meta', 'context'])
    expect(diffStats(unified)).toEqual({ added: 2, removed: 1 })
    expect(diffStats(diff.unified)).toEqual({ added: 1, removed: 0 })
  })
})

describe('groupSteps', () => {
  it('groups each run of tool calls and requests, but not reports, merges or messages', () => {
    const tool = (key: string, name = 'Bash'): Item => ({ kind: 'tool', key, call: { ...call, name }, open: false })
    const text = (key: string): Item => ({ kind: 'text', key, text: 'hi', open: false })
    const ask: Item = { kind: 'request', key: 'q', request: { id: 'q', kind: { type: 'question', questions: [] } }, open: false }
    const items = [text('a'), tool('b'), ask, tool('c'), tool('r', 'mcp__husshuss__submit_work'), tool('d'), text('e')]
    const keys = groupSteps(items).map((g) => (Array.isArray(g) ? g.map((i) => i.key) : g.key))
    expect(keys).toEqual(['a', ['b', 'q', 'c'], 'r', ['d'], 'e'])
  })
})
