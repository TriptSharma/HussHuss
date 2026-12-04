import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { waitUntil } from '../test/helpers'
import { answer, serve } from './server'

const ok = async () => ({ text: 'done' })

describe('MCP shim', () => {
  it('answers the handshake, lists tools and ignores notifications', async () => {
    const init = await answer({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, ok)
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'husshuss' } } })
    expect(await answer({ jsonrpc: '2.0', method: 'notifications/initialized' }, ok)).toBeUndefined()
    const list = (await answer({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ok)) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map((t) => t.name)).toEqual(['spawn_agent', 'wait_for_agent', 'list_agents'])
    expect(await answer({ jsonrpc: '2.0', id: 3, method: 'ping' }, ok)).toEqual({ jsonrpc: '2.0', id: 3, result: {} })
  })

  it('refuses unknown methods so the CLI falls back (server/discover)', async () => {
    expect(await answer({ jsonrpc: '2.0', id: 4, method: 'server/discover' }, ok)).toMatchObject({ id: 4, error: { code: -32601 } })
  })

  it('forwards tool calls and reports failures as tool errors', async () => {
    const seen: unknown[] = []
    const call = async (tool: string, args: Record<string, unknown>) => (seen.push([tool, args]), { text: 'started', isError: false })
    const reply = await answer({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'spawn_agent', arguments: { task: 't' } } }, call)
    expect(reply).toEqual({ jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: 'started' }], isError: false } })
    expect(seen).toEqual([['spawn_agent', { task: 't' }]])
    const down = await answer({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_agents' } }, () => Promise.reject(new Error('ENOENT')))
    expect(down).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('ENOENT') }] } })
  })

  it('serves calls concurrently over stdio, each reply with its id', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    let out = ''
    output.on('data', (d: Buffer) => (out += d))
    const slow = (tool: string) => new Promise<{ text: string }>((resolve) => setTimeout(() => resolve({ text: tool }), tool === 'wait_for_agent' ? 100 : 0))
    serve(input, output, slow)
    input.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"wait_for_agent"}}\n')
    input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_agents"}}\nnot json\n')
    await waitUntil('both replies', () => out.trim().split('\n').length === 3)
    const replies = out.trim().split('\n').map((line) => JSON.parse(line) as { id: number | null })
    expect(replies.map((r) => r.id)).toEqual([null, 2, 1]) // the parse error, then the quick call before the slow one
  })
})
