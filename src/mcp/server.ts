import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { APP_NAME } from '../core/identity'
import { type ControlCall, type ControlReply, MCP_SERVER, RUN_COMMAND, TOOLS } from '../core/control-protocol'
import { jsonLine } from '../core/json-line'

/** agentd's tool list, with the CLIs and models it has (T63); the built-in list if it can't say. */
async function toolList(call: (tool: string, args: Record<string, unknown>) => Promise<ControlReply>): Promise<readonly object[]> {
  try {
    const { text, isError } = await call('tools', {})
    if (!isError) return JSON.parse(text) as object[]
  } catch {
    // an agentd from before T63, or none: the built-in list
  }
  // Some CLIs list tools before agentd registers the new session's token.
  return process.env.HUSSHUSS_COMMANDS === '1' ? [...TOOLS, RUN_COMMAND] : TOOLS
}

// A stdio MCP server (JSON-RPC, one message per line) that forwards tool calls to agentd's control
// socket. No SDK: the CLIs need only initialize, tools/list, tools/call and ping (spike T04).

interface RpcMessage {
  jsonrpc: '2.0'
  id?: number | string
  method?: string
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> }
}

/** Answers one JSON-RPC message; undefined for notifications. `call` runs a tool through agentd. */
export async function answer(message: RpcMessage, call: (tool: string, args: Record<string, unknown>) => Promise<ControlReply>): Promise<object | undefined> {
  if (message.id === undefined) return undefined // a notification
  const reply = (result: object) => ({ jsonrpc: '2.0', id: message.id, result })
  switch (message.method) {
    case 'initialize':
      return reply({
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER, title: APP_NAME, version: '0.1.0' },
      })
    case 'tools/list':
      return reply({ tools: await toolList(call) })
    case 'tools/call': {
      const { text, isError } = await call(message.params?.name ?? '', message.params?.arguments ?? {}).catch((error: unknown) => ({
        text: `${APP_NAME} is not reachable: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      }))
      return reply({ content: [{ type: 'text', text }], isError: isError ?? false })
    }
    case 'ping':
      return reply({})
    default:
      // Both CLIs try newer methods first (server/discover) and fall back on this error (spike T04).
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } }
  }
}

/** One call over the control socket: write the call, read the one-line reply. */
export function callControl(socket: string, call: ControlCall): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const connection = connect(socket)
    connection.once('error', reject)
    connection.once('connect', () => connection.write(jsonLine(call)))
    createInterface({ input: connection })
      .once('line', (line) => {
        connection.end()
        resolve(JSON.parse(line) as ControlReply)
      })
      .on('error', () => undefined) // readline repeats the socket's errors, and throws if nobody listens
    connection.once('close', () => reject(new Error('agentd closed the connection; the app may have restarted, so check list_agents before repeating this call')))
  })
}

/** Tools that are safe to repeat when agentd drops the call midway. */
const REPEATABLE = new Set(['wait_for_agent', 'list_agents'])

/**
 * `callControl` that rides out agentd restarting (the app relaunching): it keeps trying the next
 * agentd for `patienceMs` after the first failure. A call dropped midway is repeated only if that is safe.
 */
export async function callAgentd(socket: string, call: ControlCall, patienceMs = 30_000, retryMs = 500): Promise<ControlReply> {
  let deadline: number | undefined
  for (;;) {
    try {
      return await callControl(socket, call)
    } catch (error) {
      const unreached = ['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')
      deadline ??= Date.now() + patienceMs
      if ((!unreached && !REPEATABLE.has(call.tool)) || Date.now() >= deadline) throw error
      await sleep(retryMs)
    }
  }
}

/** Serves MCP on `input`/`output` until input ends. Calls run concurrently; replies carry their ids. */
export function serve(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, call: (tool: string, args: Record<string, unknown>) => Promise<ControlReply>): void {
  createInterface({ input }).on('line', (line) => {
    if (!line.trim()) return
    let message: RpcMessage
    try {
      message = JSON.parse(line) as RpcMessage
    } catch {
      return void output.write(jsonLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }))
    }
    void answer(message, call).then((reply) => reply && output.write(jsonLine(reply)))
  })
}
