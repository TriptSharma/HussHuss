import { describe, expect, it } from 'vitest'
import { CodexProtocol } from './protocol'

// Lines shaped like the recordings in spikes/out/codex-*.jsonl (Codex 0.173.0).
const cwd = '/work/proj'
const note = (method: string, params: object) => JSON.stringify({ method, params })
const request = (id: number, method: string, params: object) => JSON.stringify({ id, method, params })
const message = (id: string, phase: string, text = '') => ({ type: 'agentMessage', id, phase, text })

async function started(): Promise<{ p: CodexProtocol; written: unknown[] }> {
  const written: unknown[] = []
  const p = new CodexProtocol(cwd, { method: 'thread/start', params: { cwd } })
  const id = p.start((line) => written.push(JSON.parse(line)))
  p.read(JSON.stringify({ id: 1, result: { userAgent: 'x' } }))
  await Promise.resolve()
  p.read(JSON.stringify({ id: 2, result: { thread: { id: 'th1' } } }))
  expect(await id).toBe('th1')
  expect(written).toEqual([
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'husshuss', version: '0.1.0' } } },
    { method: 'initialized' },
    { id: 2, method: 'thread/start', params: { cwd } },
  ])
  written.length = 0
  return { p, written }
}

describe('CodexProtocol', () => {
  it('streams agent messages, marking those that do not end the turn', async () => {
    const { p } = await started()
    expect(JSON.parse(p.user('hi'))).toEqual({ id: 3, method: 'turn/start', params: { threadId: 'th1', input: [{ type: 'text', text: 'hi' }] } })
    const events = [
      JSON.stringify({ id: 3, result: { turn: { id: 'tu1' } } }),
      note('item/started', { item: { type: 'userMessage', id: 'u' }, turnId: 'tu1' }),
      note('item/started', { item: message('m1', 'commentary'), turnId: 'tu1' }),
      note('item/agentMessage/delta', { itemId: 'm1', delta: 'Looking' }),
      note('item/completed', { item: message('m1', 'commentary', 'Looking'), turnId: 'tu1' }),
      note('item/completed', { item: message('m2', 'final_answer', 'PONG'), turnId: 'tu1' }), // whole, no deltas
      note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }),
    ].flatMap((line) => p.read(line))
    expect(events).toEqual([
      { type: 'messageStarted', id: 'tu1:m1:mid' },
      { type: 'textDelta', id: 'tu1:m1:mid', text: 'Looking' },
      { type: 'messageFinished', id: 'tu1:m1:mid' },
      { type: 'messageStarted', id: 'tu1:m2' },
      { type: 'textDelta', id: 'tu1:m2', text: 'PONG' },
      { type: 'messageFinished', id: 'tu1:m2' },
      { type: 'turnFinished', outcome: { type: 'completed' } },
    ])
  })

  it('stops a turn by its id, holding a Stop that comes before Codex names the turn (T48)', async () => {
    const { p, written } = await started()
    p.user('one')
    p.read(note('turn/started', { turn: { id: 'tu1' } }))
    expect(JSON.parse(p.interrupt())).toEqual({ id: 4, method: 'turn/interrupt', params: { threadId: 'th1', turnId: 'tu1' } })
    p.read(note('turn/completed', { turn: { id: 'tu1', status: 'interrupted' } }))

    // Stop right after turn/start: not the old turn's id, and not yet at the reply (Codex refuses until
    // turn/started), but once at turn/started.
    p.user('two')
    expect(p.interrupt()).toBe('')
    p.read(JSON.stringify({ id: 5, result: { turn: { id: 'tu2' } } }))
    expect(p.interrupt()).toBe('')
    expect(written).toEqual([])
    p.read(note('turn/started', { turn: { id: 'tu2' } }))
    expect(written).toEqual([{ id: 6, method: 'turn/interrupt', params: { threadId: 'th1', turnId: 'tu2' } }])
    expect(p.read(note('turn/completed', { turn: { id: 'tu2', status: 'interrupted' } }))).toEqual([{ type: 'turnFinished', outcome: { type: 'interrupted' } }])

    // A held Stop for a turn Codex refused is dropped with it.
    p.user('three')
    expect(p.interrupt()).toBe('')
    p.read(JSON.stringify({ id: 7, error: { code: -32600, message: 'busy' } }))
    p.user('four')
    p.read(note('turn/started', { turn: { id: 'tu4' } }))
    expect(written).toHaveLength(1)
  })

  it('turns approvals into permission requests and answers them', async () => {
    const { p } = await started()
    p.read(note('turn/started', { turn: { id: 'tu1' } }))
    const command = p.read(request(0, 'item/commandExecution/requestApproval', { turnId: 'tu1', command: "/bin/zsh -lc 'date > perm.txt'", commandActions: [{ command: 'date > perm.txt' }] }))
    expect(command).toMatchObject([{ type: 'request', request: { id: 'tu1:0', kind: { type: 'permission', tool: 'commandExecution', summary: 'date > perm.txt' } } }])
    expect(JSON.parse(p.answer('tu1:0', { type: 'allow' }))).toEqual({ id: 0, result: { decision: 'accept' } })

    // A file change's request names only the item: the summary comes from item/started.
    const change = { type: 'fileChange', id: 'fc', status: 'inProgress', changes: [{ path: `${cwd}/note.txt`, kind: { type: 'add' }, diff: 'hi\n' }] }
    expect(p.read(note('item/started', { item: change, turnId: 'tu1' }))).toMatchObject([{ type: 'toolCallStarted', call: { id: 'fc', name: 'fileChange', summary: 'note.txt' } }])
    expect(p.read(request(1, 'item/fileChange/requestApproval', { turnId: 'tu1', itemId: 'fc' }))).toMatchObject([{ request: { id: 'tu1:1', kind: { summary: 'note.txt' } } }])
    expect(JSON.parse(p.answer('tu1:1', { type: 'deny', reason: 'no' }))).toEqual({ id: 1, result: { decision: 'decline' } })
    expect(p.read(note('item/completed', { item: { ...change, status: 'completed' }, turnId: 'tu1' }))).toEqual([
      { type: 'toolCallFinished', id: 'fc', result: { isError: false, output: 'Done.', diff: { path: 'note.txt', unified: '@@ -0,0 +1,1 @@\n+hi\n' } } },
    ])

    // Answered elsewhere (in Codex itself, or withdrawn).
    p.read(request(2, 'item/commandExecution/requestApproval', { turnId: 'tu1', command: 'ls' }))
    expect(p.read(note('serverRequest/resolved', { requestId: 2 }))).toEqual([{ type: 'requestResolved', id: 'tu1:2' }])
    expect(p.read(note('serverRequest/resolved', { requestId: 2 }))).toEqual([])
  })

  it("accepts the app's own MCP tools, and refuses what it can't show", async () => {
    const { p, written } = await started()
    expect(p.read(request(5, 'mcpServer/elicitation/request', { serverName: 'husshuss' }))).toEqual([])
    expect(p.read(request(6, 'mcpServer/elicitation/request', { serverName: 'other' }))).toEqual([])
    expect(p.read(request(7, 'item/tool/requestUserInput', {}))).toEqual([])
    expect(written).toEqual([
      { id: 5, result: { action: 'accept', content: {} } },
      { id: 6, result: { action: 'decline', content: {} } },
      { id: 7, error: { code: -32601, message: 'item/tool/requestUserInput is not supported by this client' } },
    ])
  })

  it("reports each turn's tokens: what the thread's totals grew by", async () => {
    const { p } = await started()
    const usage = (input: number, cached: number, output: number) =>
      note('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: input, cachedInputTokens: cached, outputTokens: output }, last: {} } })
    p.read(usage(100, 60, 10))
    expect(p.read(note('turn/completed', { turn: { id: 'tu1', status: 'completed' } }))).toEqual([{ type: 'turnFinished', outcome: { type: 'completed' }, usage: { input: 100, cachedInput: 60, output: 10 } }])
    p.read(note('turn/started', { turn: { id: 'tu2' } }))
    p.read(usage(150, 90, 12))
    p.read(usage(230, 170, 20))
    expect(p.read(note('turn/completed', { turn: { id: 'tu2', status: 'completed' } }))).toEqual([{ type: 'turnFinished', outcome: { type: 'completed' }, usage: { input: 130, cachedInput: 110, output: 10 } }])
  })

  it('ends interrupted, failed and refused turns', async () => {
    const { p } = await started()
    p.read(note('item/started', { item: message('m1', 'final_answer'), turnId: 'tu1' }))
    expect(p.read(note('turn/completed', { turn: { status: 'interrupted' } }))).toEqual([
      { type: 'messageFinished', id: 'tu1:m1' },
      { type: 'turnFinished', outcome: { type: 'interrupted' } },
    ])
    expect(p.read(note('turn/completed', { turn: { status: 'failed', error: { message: 'usage limit' } } }))).toEqual([{ type: 'turnFinished', outcome: { type: 'failed', message: 'usage limit' } }])
    p.user('hi')
    expect(p.read(JSON.stringify({ id: 3, error: { code: -32600, message: 'bad thread' } }))).toEqual([{ type: 'turnFinished', outcome: { type: 'failed', message: 'bad thread' } }])
  })

  it('names a picked model and effort with each later turn', async () => {
    const { p } = await started()
    expect(p.configure('gpt-6-sol', 'high')).toBe('')
    expect(JSON.parse(p.user('hi'))).toMatchObject({ method: 'turn/start', params: { threadId: 'th1', model: 'gpt-6-sol', effort: 'high' } })
  })

  it('fails the start when Codex refuses the thread', async () => {
    const p = new CodexProtocol(cwd, { method: 'thread/resume', params: { threadId: 'gone' } })
    const id = p.start(() => undefined)
    p.read(JSON.stringify({ id: 1, result: {} }))
    await Promise.resolve()
    p.read(JSON.stringify({ id: 2, error: { code: -32600, message: 'no rollout found for thread id gone' } }))
    await expect(id).rejects.toThrow('no rollout found')
  })
})
