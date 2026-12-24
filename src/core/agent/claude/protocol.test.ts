import { describe, expect, it } from 'vitest'
import { ClaudeProtocol, diffOf } from './protocol'

// Lines shaped like the recordings in spikes/out/claude-*.jsonl (Claude Code 2.1.331).
const cwd = '/work/proj'
const stream = (event: object) => JSON.stringify({ type: 'stream_event', event, parent_tool_use_id: null })
const lines = {
  init: JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
  start: stream({ type: 'message_start', message: { id: 'msg_1' } }),
  thinking: stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
  textStart: stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
  delta: (text: string) => stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } }),
  textStop: stream({ type: 'content_block_stop', index: 1 }),
  toolUse: (id: string, name: string, input: object) =>
    JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'tool_use', id, name, input }] } }),
  toolResult: (id: string, content: string, isError: boolean, toolUseResult?: object) =>
    JSON.stringify({
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
      tool_use_result: toolUseResult,
    }),
  canUse: (id: string, tool: string, input: object) => JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input } }),
  result: (subtype: string) => JSON.stringify({ type: 'result', subtype, errors: subtype === 'success' ? undefined : ['boom'] }),
}

const readAll = (protocol: ClaudeProtocol, input: string[]) => input.flatMap((l) => protocol.read(l))

describe('ClaudeProtocol', () => {
  it('streams text blocks as messages and ends the turn', () => {
    const p = new ClaudeProtocol(cwd)
    expect(readAll(p, [lines.init, lines.start, lines.thinking, lines.textStart, lines.delta('PO'), lines.delta('NG'), lines.textStop, lines.result('success')])).toEqual([
      { type: 'messageStarted', id: 'msg_1:1' },
      { type: 'textDelta', id: 'msg_1:1', text: 'PO' },
      { type: 'textDelta', id: 'msg_1:1', text: 'NG' },
      { type: 'messageFinished', id: 'msg_1:1' },
      { type: 'turnFinished', outcome: { type: 'completed' } },
    ])
  })

  it('changes the model and effort, and goes back to the default effort', () => {
    const p = new ClaudeProtocol(cwd)
    const requests = (text: string) => text.trim().split('\n').map((l) => (JSON.parse(l) as { request: unknown }).request)
    expect(requests(p.configure('opus', 'max'))).toEqual([{ subtype: 'set_model', model: 'opus' }, { subtype: 'apply_flag_settings', settings: { effortLevel: 'max' } }])
    expect(requests(p.configure('haiku'))[1]).toEqual({ subtype: 'apply_flag_settings', settings: { effortLevel: null } })
  })

  it('reports tool calls with a summary, a result and a diff', () => {
    const p = new ClaudeProtocol(cwd)
    const events = readAll(p, [
      lines.toolUse('t1', 'Write', { file_path: `${cwd}/note.txt`, content: 'hi\n' }),
      lines.toolResult('t1', 'File created', false, { type: 'create', filePath: `${cwd}/note.txt`, content: 'hi\n' }),
      lines.toolUse('t2', 'Bash', { command: 'ls\nmore' }),
      lines.toolResult('t2', 'denied', true),
    ])
    expect(events).toEqual([
      { type: 'toolCallStarted', call: { id: 't1', name: 'Write', summary: 'note.txt', inputJSON: JSON.stringify({ file_path: `${cwd}/note.txt`, content: 'hi\n' }) } },
      { type: 'toolCallFinished', id: 't1', result: { isError: false, output: 'File created', diff: { path: 'note.txt', unified: '@@ -0,0 +1,1 @@\n+hi\n' } } },
      { type: 'toolCallStarted', call: { id: 't2', name: 'Bash', summary: 'ls', inputJSON: JSON.stringify({ command: 'ls\nmore' }) } },
      { type: 'toolCallFinished', id: 't2', result: { isError: true, output: 'denied' } },
    ])
  })

  it('turns a structured patch into a unified diff', () => {
    const patch = { filePath: `${cwd}/a.ts`, structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 2, lines: ['-a', '+b', '+c'] }] }
    expect(diffOf(patch, cwd)).toEqual({ path: 'a.ts', unified: '@@ -3,1 +3,2 @@\n-a\n+b\n+c\n' })
    expect(diffOf({ stdout: 'x' }, cwd)).toBeUndefined()
  })

  it('maps permissions, questions and plans to requests and answers them', () => {
    const p = new ClaudeProtocol(cwd)
    const question = { questions: [{ question: 'Tea or coffee?', options: [{ label: 'Tea', description: 'hot' }, { label: 'Coffee' }], multiSelect: false }] }
    const events = readAll(p, [
      lines.toolUse('t1', 'AskUserQuestion', question), // shown as the request card, not a tool call
      lines.canUse('r1', 'AskUserQuestion', question),
      lines.canUse('r2', 'Bash', { command: 'rm x' }),
      lines.canUse('r3', 'ExitPlanMode', { plan: '1. Do it' }),
      lines.toolResult('t1', 'answered', false),
    ])
    expect(events).toEqual([
      { type: 'request', request: { id: 'r1', kind: { type: 'question', questions: [{ text: 'Tea or coffee?', options: [{ label: 'Tea', description: 'hot' }, { label: 'Coffee' }], multiSelect: false }] } } },
      { type: 'request', request: { id: 'r2', kind: { type: 'permission', tool: 'Bash', summary: 'rm x', inputJSON: '{"command":"rm x"}' } } },
      { type: 'request', request: { id: 'r3', kind: { type: 'plan', plan: '1. Do it' } } },
    ])
    const response = (line: string) => JSON.parse(line).response
    expect(response(p.answer('r1', { type: 'answers', answers: ['Coffee'] }))).toEqual({
      subtype: 'success',
      request_id: 'r1',
      response: { behavior: 'allow', updatedInput: { ...question, answers: { 'Tea or coffee?': 'Coffee' } } },
    })
    expect(response(p.answer('r2', { type: 'deny', reason: 'not now' })).response).toEqual({ behavior: 'deny', message: 'not now' })
    expect(response(p.answer('r3', { type: 'requestChanges', feedback: 'shorter' })).response).toMatchObject({ behavior: 'deny' })
  })

  it('reports an interrupted turn, closing its open message', () => {
    const p = new ClaudeProtocol(cwd)
    readAll(p, [lines.start, lines.textStart, lines.delta('1 2 3')])
    expect(JSON.parse(p.interrupt()).request).toEqual({ subtype: 'interrupt' })
    expect(readAll(p, [lines.result('error_during_execution')])).toEqual([
      { type: 'messageFinished', id: 'msg_1:1' },
      { type: 'turnFinished', outcome: { type: 'interrupted' } },
    ])
    expect(readAll(p, [lines.result('error_during_execution')])).toEqual([{ type: 'turnFinished', outcome: { type: 'failed', message: 'boom' } }])
  })

  it('reports an API error that ends as "success" as a failed turn', () => {
    const p = new ClaudeProtocol(cwd)
    const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' })
    expect(p.read(line)).toEqual([{ type: 'turnFinished', outcome: { type: 'failed', message: 'Invalid API key · Please run /login' } }])
  })

  it("reports the turn's tokens from its result, counting cache reads and writes as input", () => {
    const p = new ClaudeProtocol(cwd)
    const usage = { input_tokens: 2, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 40 }
    expect(p.read(JSON.stringify({ type: 'result', subtype: 'success', usage }))).toEqual([
      { type: 'turnFinished', outcome: { type: 'completed' }, usage: { input: 9302, cachedInput: 9000, output: 40 } },
    ])
  })

  it('reports each model call with its tokens, time and model (T61)', () => {
    const p = new ClaudeProtocol(cwd)
    const usage = { input_tokens: 2, cache_creation_input_tokens: 8357, cache_read_input_tokens: 9451, output_tokens: 5 }
    p.read(stream({ type: 'message_start', message: { id: 'msg_1', model: 'claude-haiku-5-5', usage: { ...usage, output_tokens: 1 } } }))
    expect(p.read(stream({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage }))).toEqual([
      { type: 'usage', usage: { input: 17810, cachedInput: 9451, output: 5 }, ms: expect.any(Number), model: 'claude-haiku-5-5' },
    ])
  })

  it('ignores sub-agent traffic and lines that are not JSON', () => {
    const p = new ClaudeProtocol(cwd)
    const sub = JSON.stringify({ type: 'assistant', parent_tool_use_id: 'task1', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }] } })
    expect(readAll(p, [sub, 'not json'])).toEqual([])
  })
})
