import { relative } from 'node:path'
import { MCP_SERVER } from '../../control-protocol'
import type { AgentEvent, Answer, FileDiff, MessageID, RequestID, TokenUsage, ToolResult, TurnOutcome } from '../interface'
import type { CliProtocol } from '../runner-link'
import { jsonLine } from '../../json-line'

// Codex's app-server protocol (`codex app-server`: JSON-RPC, one message per line), as recorded by the
// spikes in spikes/out/codex-*.jsonl and its schema in spikes/out/codex-schema/. Runs inside agent-runner.

/** How the runner opens its thread: `thread/start`, `thread/resume` or `thread/fork`, with their params. */
export interface CodexStart {
  method: 'thread/start' | 'thread/resume' | 'thread/fork'
  params: Record<string, unknown>
}

/** Marks an agent message that doesn't end its turn: Codex forks only at turn ends (spike T06). */
export const MID_TURN = ':mid'

/** CLI output: checked field by field where it is read. */
type Json = Record<string, any>

export class CodexProtocol implements CliProtocol {
  private write: (line: string) => void = () => undefined
  private nextID = 1
  private calls = new Map<number, { resolve: (result: Json) => void; reject: (error: Error) => void }>()
  private threadID = ''
  /**
   * The running turn's id, from turn/started: Codex stops a turn only by its id, and refuses until then
   * ("no active turn to interrupt"), though turn/start's reply already names it.
   */
  private turnID = ''
  /** A Stop that came before turn/started: sent as soon as it arrives (T48). */
  private stopHeld = false
  /** The thread's token totals, now and when the running turn started. */
  private total: TokenUsage = { input: 0, cachedInput: 0, output: 0 }
  private turnStart: TokenUsage = this.total
  /** When the thread's totals last changed, or the turn started: a model call's time runs from there (T61). */
  private callStart = 0
  private turnStartCall = 0
  /** Message id of each open agent message, by item id. */
  private openText = new Map<string, MessageID>()
  /** Tool items by id: a file change's approval request names only the item. */
  private items = new Map<string, Json>()
  /** JSON-RPC id of each open approval request. */
  private requests = new Map<RequestID, number | string>()
  /** The model and effort picked since the thread opened: each turn names them, and Codex keeps them for later ones. */
  private picked: { model?: string; effort?: string } = {}

  constructor(
    private readonly cwd: string,
    private readonly startWith: CodexStart,
  ) {}

  async start(write: (line: string) => void): Promise<string> {
    this.write = write
    await this.call('initialize', { clientInfo: { name: MCP_SERVER, version: '0.1.0' } })
    write(line({ method: 'initialized' }))
    const result = await this.call(this.startWith.method, this.startWith.params)
    this.threadID = String(result.thread?.id ?? '')
    if (!this.threadID) throw new Error(`${this.startWith.method} returned no thread`)
    return this.threadID
  }

  read(text: string): AgentEvent[] {
    let msg: Json
    try {
      msg = JSON.parse(text)
    } catch {
      return []
    }
    if (msg.method === undefined) return this.response(msg)
    if (msg.id !== undefined) return this.serverRequest(msg.id, msg.method, msg.params ?? {})
    return this.notification(msg.method, msg.params ?? {})
  }

  user(text: string): string {
    this.turnStartCall = this.nextID++
    return line({ id: this.turnStartCall, method: 'turn/start', params: { threadId: this.threadID, input: [{ type: 'text', text }], ...this.picked } })
  }

  /** Sent with the next turn. Codex keeps its last effort when none is named, so the app names the model's default. */
  configure(model: string, effort?: string): string {
    this.picked = { model, effort }
    return ''
  }

  answer(id: RequestID, answer: Answer): string {
    const rpcID = this.requests.get(id)
    this.requests.delete(id)
    // shortcut: Codex's decline takes no reason, so a deny's reason is dropped.
    return line({ id: rpcID, result: { decision: answer.type === 'allow' ? 'accept' : 'decline' } })
  }

  interrupt(): string {
    if (this.turnID) return this.interruptLine()
    this.stopHeld = true
    return ''
  }

  private interruptLine(): string {
    return line({ id: this.nextID++, method: 'turn/interrupt', params: { threadId: this.threadID, turnId: this.turnID } })
  }

  private turnNamed(id: string | undefined): void {
    if (!id) return
    this.turnID = id
    if (!this.stopHeld) return
    this.stopHeld = false
    this.write(this.interruptLine())
  }

  private call(method: string, params: unknown): Promise<Json> {
    const id = this.nextID++
    this.write(line({ id, method, params }))
    return new Promise((resolve, reject) => this.calls.set(id, { resolve, reject }))
  }

  private response(msg: Json): AgentEvent[] {
    const call = this.calls.get(msg.id)
    this.calls.delete(msg.id)
    if (call) {
      if (msg.error) call.reject(new Error(String(msg.error.message ?? JSON.stringify(msg.error))))
      else call.resolve(msg.result ?? {})
      return []
    }
    if (msg.id !== this.turnStartCall) return []
    if (msg.error) this.stopHeld = false
    // A turn that never started still has to finish, or the runner waits for it forever.
    return msg.error ? [{ type: 'turnFinished', outcome: { type: 'failed', message: String(msg.error.message ?? 'turn/start failed') } }] : []
  }

  private serverRequest(rpcID: number | string, method: string, params: Json): AgentEvent[] {
    const id = `${params.turnId ?? this.turnID}:${rpcID}`
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        this.requests.set(id, rpcID)
        const command = String(params.commandActions?.[0]?.command ?? params.command ?? '')
        const inputJSON = JSON.stringify({ command: params.command, cwd: params.cwd, reason: params.reason })
        return [{ type: 'request', request: { id, kind: { type: 'permission', tool: 'commandExecution', summary: command.split('\n')[0]!, inputJSON } } }]
      }
      case 'item/fileChange/requestApproval': {
        this.requests.set(id, rpcID)
        const changes: Json[] = this.items.get(params.itemId)?.changes ?? []
        const summary = changes.map((c) => this.path(c.path)).join(', ') || String(params.reason ?? 'Edit files')
        return [{ type: 'request', request: { id, kind: { type: 'permission', tool: 'fileChange', summary, inputJSON: JSON.stringify({ changes, reason: params.reason }) } } }]
      }
      case 'mcpServer/elicitation/request':
        // Codex asks before every MCP tool call (spike T05); the app's own tools need no asking.
        this.write(line({ id: rpcID, result: { action: params.serverName === MCP_SERVER ? 'accept' : 'decline', content: {} } }))
        return []
      default:
        this.write(line({ id: rpcID, error: { code: -32601, message: `${method} is not supported by this client` } }))
        return []
    }
  }

  private notification(method: string, params: Json): AgentEvent[] {
    switch (method) {
      case 'turn/started':
        this.turnNamed(params.turn?.id)
        this.turnStart = this.total
        this.callStart = Date.now()
        return []
      case 'thread/tokenUsage/updated': {
        const total = params.tokenUsage?.total ?? {}
        const before = this.total
        this.total = { input: total.inputTokens ?? 0, cachedInput: total.cachedInputTokens ?? 0, output: total.outputTokens ?? 0 }
        // Each update follows a model call (T61). shortcut: untested on a signed-in Codex (T46); check one update comes per call.
        const usage = { input: this.total.input - before.input, cachedInput: this.total.cachedInput - before.cachedInput, output: this.total.output - before.output }
        const ms = Date.now() - this.callStart
        this.callStart = Date.now()
        return usage.input || usage.output ? [{ type: 'usage', usage, ms }] : []
      }
      case 'item/started':
        return this.itemStarted(params.item ?? {}, params.turnId ?? this.turnID)
      case 'item/agentMessage/delta': {
        const id = this.openText.get(params.itemId)
        return id && params.delta ? [{ type: 'textDelta', id, text: String(params.delta) }] : []
      }
      case 'item/completed':
        return this.itemCompleted(params.item ?? {}, params.turnId ?? this.turnID)
      case 'serverRequest/resolved': {
        const id = [...this.requests].find(([, rpcID]) => rpcID === params.requestId)?.[0]
        if (!id) return []
        this.requests.delete(id)
        return [{ type: 'requestResolved', id }]
      }
      case 'turn/completed':
        return this.turnCompleted(params.turn ?? {})
    }
    return []
  }

  private itemStarted(item: Json, turnID: string): AgentEvent[] {
    if (item.type === 'agentMessage') {
      const id = `${turnID}:${item.id}${item.phase === 'commentary' ? MID_TURN : ''}`
      this.openText.set(item.id, id)
      return [{ type: 'messageStarted', id }]
    }
    if (!TOOL_ITEMS.has(item.type)) return []
    this.items.set(item.id, item)
    return [{ type: 'toolCallStarted', call: { id: item.id, name: toolName(item), summary: this.summarize(item), inputJSON: JSON.stringify(toolInput(item)) } }]
  }

  private itemCompleted(item: Json, turnID: string): AgentEvent[] {
    if (item.type === 'agentMessage') {
      const events = this.openText.has(item.id) ? [] : this.itemStarted(item, turnID)
      const id = this.openText.get(item.id)!
      this.openText.delete(item.id)
      // A message that arrives whole, with no deltas, still needs its text.
      if (events.length > 0 && item.text) events.push({ type: 'textDelta', id, text: String(item.text) })
      return [...events, { type: 'messageFinished', id }]
    }
    if (!this.items.delete(item.id)) return []
    const result: ToolResult = { isError: item.status !== 'completed', output: outputOf(item) }
    const diff = item.type === 'fileChange' && !result.isError ? this.diffOf(item.changes?.[0]) : undefined
    if (diff) result.diff = diff
    return [{ type: 'toolCallFinished', id: item.id, result }]
  }

  private turnCompleted(turn: Json): AgentEvent[] {
    // An interrupted message gets no item/completed.
    const events: AgentEvent[] = [...this.openText.values()].map((id) => ({ type: 'messageFinished', id }))
    this.openText.clear()
    this.items.clear()
    this.requests.clear()
    this.turnID = '' // a later Stop must not name this turn
    this.stopHeld = false
    // Codex reports the thread's running total: the turn's share is what it grew by.
    const usage = { input: this.total.input - this.turnStart.input, cachedInput: this.total.cachedInput - this.turnStart.cachedInput, output: this.total.output - this.turnStart.output }
    const outcome: TurnOutcome =
      turn.status === 'completed' ? { type: 'completed' } : turn.status === 'interrupted' ? { type: 'interrupted' } : { type: 'failed', message: String(turn.error?.message ?? turn.status ?? 'failed') }
    events.push(this.total === this.turnStart ? { type: 'turnFinished', outcome } : { type: 'turnFinished', outcome, usage })
    return events
  }

  private path(path: unknown): string {
    const p = String(path ?? '')
    return p.startsWith(this.cwd + '/') ? relative(this.cwd, p) : p
  }

  private summarize(item: Json): string {
    switch (item.type) {
      case 'commandExecution':
        return String(item.commandActions?.[0]?.command ?? item.command ?? '').split('\n')[0]!.slice(0, 200)
      case 'fileChange':
        return (item.changes ?? []).map((c: Json) => this.path(c.path)).join(', ')
      case 'mcpToolCall':
        return JSON.stringify(item.arguments ?? {}).slice(0, 200)
      case 'webSearch':
        return String(item.query ?? '')
    }
    return ''
  }

  /** A new file reports its content; an edit reports a unified diff. */
  private diffOf(change: Json | undefined): FileDiff | undefined {
    if (!change || typeof change.diff !== 'string') return undefined
    const path = this.path(change.path)
    if (change.kind?.type !== 'add') return change.diff.includes('@@') ? { path, unified: change.diff.slice(change.diff.indexOf('@@')) } : undefined
    const lines = change.diff.replace(/\n$/, '').split('\n')
    return { path, unified: `@@ -0,0 +1,${lines.length} @@\n${lines.map((l: string) => '+' + l).join('\n')}\n` }
  }
}

const TOOL_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'])

const line = jsonLine

const toolName = (item: Json): string => (item.type === 'mcpToolCall' ? `${item.server}.${item.tool}` : String(item.type))

function toolInput(item: Json): Json {
  switch (item.type) {
    case 'commandExecution':
      return { command: item.command, cwd: item.cwd }
    case 'fileChange':
      return { changes: item.changes }
    case 'mcpToolCall':
      return item.arguments ?? {}
  }
  return { query: item.query }
}

function outputOf(item: Json): string {
  switch (item.type) {
    case 'commandExecution':
      return String(item.aggregatedOutput ?? (item.exitCode === undefined || item.exitCode === null ? item.status : `exit ${item.exitCode}`))
    case 'fileChange':
      return item.status === 'completed' ? 'Done.' : String(item.status)
    case 'mcpToolCall':
      return item.error ? String(item.error.message ?? JSON.stringify(item.error)) : (item.result?.content ?? []).map((c: Json) => c.text ?? '').join('\n')
  }
  return String(item.status ?? '')
}
