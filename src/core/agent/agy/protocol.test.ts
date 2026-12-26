import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../interface'
import { type AgyStart, AgyProtocol } from './protocol'

// Lines trimmed from the recordings in spikes/out/agy-*.jsonl (agy 1.6.3, G1).
const cwd = '/tmp/agy-spike/allow'
const sid = '2741568b-43c0-49c5-9f10-cdd773112a55'
const update = (u: object) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } })
const reply = (id: number | string, result: object) => JSON.stringify({ jsonrpc: '2.0', result, id })
const chunk = (messageId: string, text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId })
const turnUsage = (inputTokens: number, outputTokens: number, cachedReadTokens: number) =>
  update({ sessionUpdate: 'usage_update', used: 1, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: inputTokens + outputTokens + cachedReadTokens } } } })
const usage = (inputTokens: number, outputTokens: number, cachedReadTokens: number) => ({ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: inputTokens + outputTokens + cachedReadTokens })

const ls = { toolCallId: 'call_9175265609812924502', name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls', WaitMsBeforeAsync: 5000, toolSummary: 'List directory contents' } }
const write = { toolCallId: 'call_11093297239997712963', name: 'write_file', kind: 'edit', title: 'File allow.txt', locations: [{ path: `${cwd}/allow.txt` }], rawInput: { Content: 'allow', Path: `${cwd}/allow.txt` } }
const permission = (id: string, toolCall: object) =>
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/request_permission',
    params: { sessionId: sid, toolCall: { sessionUpdate: 'tool_call', status: 'pending', ...toolCall }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] },
    id,
  })

async function started(spec: Partial<AgyStart> = {}): Promise<{ p: AgyProtocol; written: any[] }> {
  const written: any[] = []
  const p = new AgyProtocol(cwd, { method: 'session/new', mcpServers: [], ...spec })
  const id = p.start((line) => written.push(JSON.parse(line)))
  const answer = async (result: object) => {
    p.read(reply(written.at(-1).id, result))
    await new Promise((resolve) => setImmediate(resolve))
  }
  await answer({ protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } } } })
  await answer({})
  await answer({ sessionId: spec.sessionId && spec.method === 'session/resume' ? spec.sessionId : sid, models: { currentModelId: 'gemini-helium-high' } })
  if (spec.model) await answer({})
  await id
  return { p, written }
}

describe('AgyProtocol', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
  afterEach(() => vi.useRealTimers())

  it('signs in with the API key and opens the session, with the instructions and model', async () => {
    const { written } = await started({ instructions: 'You are a sub-agent.', model: 'gemini-4-hydrogen', effort: 'low' })
    expect(written).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } },
      { jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'gemini-api-key' } },
      { jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: 'You are a sub-agent.' } } } } },
      { jsonrpc: '2.0', id: 4, method: 'session/set_model', params: { sessionId: sid, modelId: 'gemini-4-hydrogen-low' } },
    ])
  })

  it('resumes, and forks after the turn holding a message', async () => {
    const resumed = await started({ method: 'session/resume', sessionId: 'old' })
    expect(resumed.written[2]).toMatchObject({ method: 'session/resume', params: { sessionId: 'old', cwd, mcpServers: [] } })
    const forked = await started({ method: 'session/fork', sessionId: 'old', messageId: 'step-1' })
    expect(forked.written[2]).toMatchObject({ method: 'session/fork', params: { sessionId: 'old', cwd, mcpServers: [], _meta: { jetbrains: { air: { fork: { messageId: 'step-1' } } } } } })
  })

  it('fails the start when agy refuses', async () => {
    const p = new AgyProtocol(cwd, { method: 'session/new', mcpServers: [] })
    const id = p.start(() => undefined)
    p.read(reply(1, {}))
    await new Promise((resolve) => setImmediate(resolve))
    p.read(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Authentication required' }, id: 2 }))
    await expect(id).rejects.toThrow('Authentication required')
  })

  it('streams text, tool calls and a permission request, and reports each model call (agy-allow)', async () => {
    const { p, written } = await started()
    expect(JSON.parse(p.user('Create allow.txt, then run ls'))).toEqual({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'Create allow.txt, then run ls' }] } })
    written.length = 0
    const events: AgentEvent[] = []
    const read = (line: string) => events.push(...p.read(line))
    read(update({ sessionUpdate: 'available_commands_update', availableCommands: [] }))
    read(update({ sessionUpdate: 'usage_update', used: 0, size: 1048576 }))
    read(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking.' }, messageId: 'step-1' }))
    vi.setSystemTime(Date.now() + 1000)
    read(turnUsage(11553, 270, 0))
    read(update({ sessionUpdate: 'tool_call', status: 'in_progress', ...write }))
    read(update({ sessionUpdate: 'tool_call_update', status: 'completed', ...write, rawOutput: {}, content: [{ type: 'diff', path: `${cwd}/allow.txt`, newText: 'allow' }] }))
    vi.setSystemTime(Date.now() + 500)
    read(turnUsage(14061, 321, 9338))
    read(update({ sessionUpdate: 'tool_call', status: 'in_progress', ...ls }))
    read(update({ sessionUpdate: 'tool_call_update', status: 'pending', ...ls }))
    read(permission('1', ls))
    expect(JSON.parse(p.answer('call_9175265609812924502:1', { type: 'allow' }))).toEqual({ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } })
    read(update({ sessionUpdate: 'tool_call_update', status: 'in_progress', ...ls }))
    const output = 'Command exited with code 0.\n\nCommand output:\nallow.txt\r\n'
    read(update({ sessionUpdate: 'tool_call_update', status: 'completed', ...ls, rawOutput: { output, exit_code: 0 }, content: [{ type: 'content', content: { type: 'text', text: output } }] }))
    read(chunk('step-5', 'Created [allow'))
    read(chunk('step-5', '.txt](file:///tmp/agy-spike/allow/allow.txt).'))
    read(turnUsage(16197, 382, 19135))
    read(reply(4, { stopReason: 'end_turn', usage: usage(16197, 382, 19135) }))
    expect(events).toEqual([
      { type: 'usage', usage: { input: 11553, cachedInput: 0, output: 270 }, ms: 1000, model: 'gemini-helium-high' },
      { type: 'toolCallStarted', call: { id: write.toolCallId, name: 'write_file', summary: 'allow.txt', inputJSON: JSON.stringify(write.rawInput) } },
      { type: 'toolCallFinished', id: write.toolCallId, result: { isError: false, output: 'Done.', diff: { path: 'allow.txt', unified: '@@ -0,0 +1,1 @@\n+allow\n' } } },
      { type: 'usage', usage: { input: 2508 + 9338, cachedInput: 9338, output: 51 }, ms: 500, model: 'gemini-helium-high' },
      { type: 'toolCallStarted', call: { id: ls.toolCallId, name: 'run_command', summary: 'ls', inputJSON: JSON.stringify(ls.rawInput) } },
      { type: 'request', request: { id: 'call_9175265609812924502:1', kind: { type: 'permission', tool: 'run_command', summary: 'ls', inputJSON: JSON.stringify(ls.rawInput) } } },
      { type: 'toolCallFinished', id: ls.toolCallId, result: { isError: false, output } },
      { type: 'messageStarted', id: 'step-5' },
      { type: 'textDelta', id: 'step-5', text: 'Created [allow' },
      { type: 'textDelta', id: 'step-5', text: '.txt](file:///tmp/agy-spike/allow/allow.txt).' },
      { type: 'usage', usage: { input: 2136 + 9797, cachedInput: 9797, output: 61 }, ms: 0, model: 'gemini-helium-high' },
      { type: 'messageFinished', id: 'step-5' },
      // The prompt reply's totals: input + cachedRead + output = agy's totalTokens (35714).
      { type: 'turnFinished', outcome: { type: 'completed' }, usage: { input: 35332, cachedInput: 19135, output: 382 } },
    ])
  })

  it('denies with the reject option, and allows for the session where agy offers it', async () => {
    const { p } = await started()
    p.user('hi')
    p.read(permission('1', ls))
    expect(JSON.parse(p.answer('call_9175265609812924502:1', { type: 'deny', reason: 'no' })).result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    // agy-deny: the call then fails and the turn still ends normally.
    const denied = 'permission check failed for unsandboxed "ls": user denied permission to run command:\nls'
    expect(p.read(update({ sessionUpdate: 'tool_call_update', status: 'failed', ...ls, content: [{ type: 'content', content: { type: 'text', text: denied } }] }))).toEqual([
      { type: 'toolCallStarted', call: { id: ls.toolCallId, name: 'run_command', summary: 'ls', inputJSON: JSON.stringify(ls.rawInput) } },
      { type: 'toolCallFinished', id: ls.toolCallId, result: { isError: true, output: denied } },
    ])
    const always = JSON.stringify({ jsonrpc: '2.0', method: 'session/request_permission', params: { toolCall: ls, options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'b', kind: 'allow_always' }] }, id: '2' })
    p.read(always)
    expect(JSON.parse(p.answer('call_9175265609812924502:2', { type: 'allow', forSession: true })).result).toEqual({ outcome: { outcome: 'selected', optionId: 'b' } })
  })

  it('resolves a request that agy moves on from', async () => {
    const { p } = await started()
    p.user('hi')
    p.read(update({ sessionUpdate: 'tool_call', status: 'pending', ...ls }))
    p.read(permission('1', ls))
    expect(p.read(update({ sessionUpdate: 'tool_call_update', status: 'in_progress', ...ls }))).toEqual([{ type: 'requestResolved', id: 'call_9175265609812924502:1' }])
  })

  it("allows the app's own MCP tools, and refuses other requests (agy-mcp)", async () => {
    const { p, written } = await started()
    written.length = 0
    const ask = { toolCallId: 'call_5586687021496918766', name: 'call_mcp_tool', kind: 'execute', rawInput: { Arguments: { options: ['red', 'blue'], question: 'Which colour?' }, ServerName: 'husshuss', ToolName: 'ask_user' } }
    expect(p.read(update({ sessionUpdate: 'tool_call', status: 'in_progress', ...ask }))).toMatchObject([{ type: 'toolCallStarted', call: { name: 'husshuss.ask_user', summary: '{"options":["red","blue"],"question":"Which colour?"}' } }])
    expect(p.read(permission('1', ask))).toEqual([])
    expect(p.read(JSON.stringify({ jsonrpc: '2.0', method: 'elicitation/create', params: {}, id: '2' }))).toEqual([])
    expect(written).toEqual([
      { jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
      { jsonrpc: '2.0', id: '2', error: { code: -32601, message: 'elicitation/create is not supported by this client' } },
    ])
    expect(p.read(update({ sessionUpdate: 'tool_call_update', status: 'completed', ...ask, rawOutput: 'The user picked: red', content: [{ type: 'content', content: { type: 'text', text: 'The user picked: red' } }] }))).toEqual([
      { type: 'toolCallFinished', id: ask.toolCallId, result: { isError: false, output: 'The user picked: red' } },
    ])
  })

  it('reports a model error sent as agent text as a failed turn (agy-mcp)', async () => {
    const { p } = await started()
    p.user('hi')
    const events = [
      chunk('step-5', '\n⚠ agent'), // held: it could still be the error
      chunk('step-5', ' executor error: generating and executing: Error 429, Message: You exceeded your current quota'),
      reply(4, { stopReason: 'end_turn', usage: usage(14519, 321, 9778) }),
    ].flatMap((line) => p.read(line))
    expect(events).toEqual([
      { type: 'turnFinished', outcome: { type: 'failed', message: 'agent executor error: generating and executing: Error 429, Message: You exceeded your current quota' } },
    ].map((e) => ({ ...e, usage: { input: 24297, cachedInput: 9778, output: 321 } })))
    // Text that only starts like it is shown.
    p.user('again')
    expect([chunk('step-7', '\n'), chunk('step-7', '⚠ careful')].flatMap((line) => p.read(line))).toEqual([
      { type: 'messageStarted', id: 'step-7' },
      { type: 'textDelta', id: 'step-7', text: '\n⚠ careful' },
    ])
  })

  it('cancels a turn, answering its open requests (agy-cancel)', async () => {
    const { p } = await started()
    p.user('Count slowly from 1 to 200')
    p.read(chunk('step-1', '1: One is the smallest positive integer'))
    p.read(permission('1', ls))
    expect(p.interrupt().trimEnd().split('\n').map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } },
      { jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'cancelled' } } },
    ])
    p.read(update({ sessionUpdate: 'tool_call', status: 'in_progress', ...write }))
    p.read(turnUsage(11541, 1104, 0))
    expect(p.read(reply(4, { stopReason: 'cancelled', usage: usage(11541, 1104, 0) }))).toEqual([
      { type: 'toolCallFinished', id: write.toolCallId, result: { isError: true, output: 'failed' } },
      { type: 'turnFinished', outcome: { type: 'interrupted' }, usage: { input: 11541, cachedInput: 0, output: 1104 } },
    ])
    // The next turn starts its usage afresh.
    p.user('Reply with exactly: still here')
    expect(p.read(turnUsage(11604, 34, 0))).toMatchObject([{ type: 'usage', usage: { input: 11604, cachedInput: 0, output: 34 } }])
  })

  it('ends a refused prompt, and one that stops for another reason, as failed', async () => {
    const { p } = await started()
    p.user('hi')
    expect(p.read(JSON.stringify({ jsonrpc: '2.0', error: { code: -32002, message: 'session not found' }, id: 4 }))).toEqual([{ type: 'turnFinished', outcome: { type: 'failed', message: 'session not found' } }])
    p.user('hi')
    expect(p.read(reply(5, { stopReason: 'max_tokens' }))).toEqual([{ type: 'turnFinished', outcome: { type: 'failed', message: 'max_tokens' } }])
  })

  it('shows an edit as a diff of the changed lines', async () => {
    const { p } = await started()
    const edit = { toolCallId: 'e1', name: 'edit_file', kind: 'edit', locations: [{ path: `${cwd}/a.txt` }], rawInput: { Path: `${cwd}/a.txt` } }
    p.read(update({ sessionUpdate: 'tool_call', status: 'in_progress', ...edit }))
    const content = [{ type: 'diff', path: `${cwd}/a.txt`, oldText: '1\n2\n3\n4\n5\n6\n', newText: '1\n2\n3\n4\nfive\n6\n' }]
    expect(p.read(update({ sessionUpdate: 'tool_call_update', status: 'completed', ...edit, content }))).toEqual([
      { type: 'toolCallFinished', id: 'e1', result: { isError: false, output: 'Done.', diff: { path: 'a.txt', unified: '@@ -2,5 +2,5 @@\n 2\n 3\n 4\n-5\n+five\n 6\n' } } },
    ])
  })

  it('changes the model and effort through one model id, or the family alone', async () => {
    const { p } = await started()
    p.read(update({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'gemini-4-hydrogen' }, { id: 'thought_level', currentValue: 'low' }] }))
    p.user('hi')
    expect(p.read(turnUsage(10, 1, 0))).toMatchObject([{ type: 'usage', model: 'gemini-4-hydrogen-low' }])
    expect(JSON.parse(p.configure('gemini-4-neon', 'high'))).toMatchObject({ method: 'session/set_model', params: { sessionId: sid, modelId: 'gemini-4-neon-high' } })
    expect(JSON.parse(p.configure('gemini-4-neon-low', 'xhigh'))).toMatchObject({ method: 'session/set_model', params: { modelId: 'gemini-4-neon-xhigh' } })
    expect(JSON.parse(p.configure('gemini-4-neon-low'))).toMatchObject({ method: 'session/set_model', params: { modelId: 'gemini-4-neon-low' } })
    expect(JSON.parse(p.configure('gemini-4-carbon'))).toMatchObject({ method: 'session/set_config_option', params: { sessionId: sid, configId: 'model', value: 'gemini-4-carbon' } })
  })

  it('starts a new message at each new step id', async () => {
    const { p } = await started()
    p.user('hi')
    expect([chunk('step-1', 'a'), chunk('step-2', 'b')].flatMap((line) => p.read(line))).toEqual([
      { type: 'messageStarted', id: 'step-1' },
      { type: 'textDelta', id: 'step-1', text: 'a' },
      { type: 'messageFinished', id: 'step-1' },
      { type: 'messageStarted', id: 'step-2' },
      { type: 'textDelta', id: 'step-2', text: 'b' },
    ])
  })
})
