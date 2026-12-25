import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { waitUntil } from '../test/helpers'
import { toolsFor } from '../core/control-protocol'
import { answer, callAgentd, callControl, serve } from './server'

const ok = async () => ({ text: 'done' })

describe('MCP shim', () => {
  it('answers the handshake, lists tools and ignores notifications', async () => {
    const init = await answer({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, ok)
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'husshuss' } } })
    expect(await answer({ jsonrpc: '2.0', method: 'notifications/initialized' }, ok)).toBeUndefined()
    const list = (await answer({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ok)) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map((t) => t.name)).toEqual([
      ...['spawn_agent', 'wait_for_agent', 'list_agents', 'submit_work', 'merge_agent'],
      ...['send_to_agent', 'get_agent_status', 'stop_agent', 'ask_user', 'create_task', 'handoff_history', 'update_task', 'claim_task', 'release_task', 'transfer_task', 'list_tasks'],
    ])
    expect(await answer({ jsonrpc: '2.0', id: 3, method: 'ping' }, ok)).toEqual({ jsonrpc: '2.0', id: 3, result: {} })
  })

  it("lists agentd's CLIs and models for spawn_agent (T63)", async () => {
    const tools = toolsFor([{ kind: 'claude-code', label: 'Claude Code', models: [{ id: 'haiku', note: 'cheapest' }] }, { kind: 'codex', label: 'Codex' }, { kind: 'agy', label: 'Antigravity' }])
    const call = async (tool: string) => ({ text: tool === 'tools' ? JSON.stringify(tools) : 'done' })
    const list = (await answer({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, call)) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { enum?: string[]; description?: string }> } }[] } }
    const spawn = list.result.tools.find((t) => t.name === 'spawn_agent')!.inputSchema.properties
    expect(spawn.agent_type?.enum).toEqual(['claude-code', 'codex', 'agy'])
    expect(spawn.model?.description).toContain('Claude Code: haiku, cheapest. Codex: any model name it accepts. Antigravity: any model name it accepts.')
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

  it("rejects, and doesn't crash the shim, when agentd isn't there", async () => {
    await expect(callControl('/tmp/husshuss-no-such-agentd.sock', { token: 't', tool: 'list_agents', args: {} })).rejects.toThrow('ENOENT')
  })

  it('rides out agentd restarting, repeating only calls that are safe to repeat', async () => {
    const path = join(tmpdir(), `husshuss-${randomUUID().slice(0, 8)}.sock`)
    let connections = 0
    // An agentd that drops each tool's first call midway, as one that quits does, and answers the rest.
    const seen = new Set<string>()
    const server: Server = createServer((socket) => {
      connections++
      socket.once('data', (data) => {
        const { tool } = JSON.parse(String(data)) as { tool: string }
        if (seen.has(tool)) return void socket.end(JSON.stringify({ text: `${tool} answered` }) + '\n')
        seen.add(tool)
        socket.destroy()
      })
    })
    const waiting = callAgentd(path, { token: 't', tool: 'wait_for_agent', args: {} }, 5000, 20)
    await sleep(100) // no agentd yet
    await new Promise<void>((resolve) => server.listen(path, resolve))
    expect(await waiting).toEqual({ text: 'wait_for_agent answered' })

    connections = 0
    await expect(callAgentd(path, { token: 't', tool: 'spawn_agent', args: {} }, 5000, 20)).rejects.toThrow('check list_agents')
    expect(connections).toBe(1) // not repeated: agentd may have started it
    await new Promise((resolve) => server.close(resolve))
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
