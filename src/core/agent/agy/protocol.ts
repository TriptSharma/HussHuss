import { relative } from 'node:path'
import { MCP_SERVER } from '../../control-protocol'
import type { AgentEvent, Answer, FileDiff, MessageID, RequestID, TokenUsage, ToolResult, TurnOutcome } from '../interface'
import type { CliProtocol } from '../runner-link'
import { jsonLine } from '../../json-line'

// agy's ACP server (`agy acp`: JSON-RPC 2.0, one message per line), as recorded by the G1 spike in
// spikes/out/agy-*.jsonl (agy 1.6.3). Runs inside agent-runner.

/** How the runner opens its session, from the adapter. The working directory is the runner's. */
export interface AgyStart {
  method: 'session/new' | 'session/resume' | 'session/fork'
  /** For resume and fork: the session to continue or branch. */
  sessionId?: string
  /** For fork: an agent message id (`step-N`); agy branches after the turn holding it (G1). */
  messageId?: string
  mcpServers: unknown[]
  /** Appended to agy's own system prompt, through `_meta.antigravity.systemPrompt.append` (a string). */
  instructions?: string
  /** A model family (`gemini-4-hydrogen`) or a full id (`gemini-4-hydrogen-low`); see `modelLine`. */
  model?: string
  effort?: string
}

/** How agy reports a failed model call: as agent text, with `stopReason: end_turn` (G1). */
export const ERROR_TEXT = '⚠ agent executor error:'

/** agy's thinking levels: the last part of each model id, and the values of the `thought_level` option. */
const LEVEL = /-(low|medium|high|xhigh)$/

/** CLI output: checked field by field where it is read. */
type Json = Record<string, any>

/** An agent message being read. Its first text is held while it could still be an error report. */
interface OpenText {
  id: MessageID
  text: string
  state: 'probe' | 'text' | 'error'
}

export class AgyProtocol implements CliProtocol {
  /** session/cancel is valid at any time, and agy can be silent for minutes while it retries a 503 (G1). */
  readonly interruptsAnyTime = true
  private write: (line: string) => void = () => undefined
  private nextID = 1
  private calls = new Map<number, { resolve: (result: Json) => void; reject: (error: Error) => void }>()
  private sessionID = ''
  /** The running turn's `session/prompt` id: its reply ends the turn. */
  private promptCall = 0
  private openText?: OpenText
  /** The turn's failed model call, reported as text. */
  private turnError = ''
  /** agy's usage for the running turn so far: each update adds the latest model call. */
  private turnTotal: TokenUsage = { input: 0, cachedInput: 0, output: 0 }
  /** When the running model call's input was ready: the prompt, or the last call's end (T61). */
  private callStart = 0
  private model?: string
  /** Tool calls by id, merged from their updates, until they finish. */
  private tools = new Map<string, Json>()
  /** Each open permission request: its JSON-RPC id, options and tool call. */
  private requests = new Map<RequestID, { rpcID: number | string; options: Json[]; toolCallID: string }>()

  constructor(
    private readonly cwd: string,
    private readonly startWith: AgyStart,
  ) {}

  async start(write: (line: string) => void): Promise<string> {
    this.write = write
    await this.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
    // Always the API key: Google doesn't allow a personal Google sign-in behind an orchestrator (G1).
    await this.call('authenticate', { methodId: 'gemini-api-key' })
    const { method, sessionId, messageId, mcpServers, instructions, model, effort } = this.startWith
    const meta: Json = instructions ? { antigravity: { systemPrompt: { append: instructions } } } : {}
    if (method === 'session/fork' && messageId) meta.jetbrains = { air: { fork: { messageId } } }
    const params: Json = { ...(method === 'session/new' ? {} : { sessionId }), cwd: this.cwd, mcpServers, ...(Object.keys(meta).length ? { _meta: meta } : {}) }
    const result = await this.call(method, params)
    // session/resume may answer without the id it was given.
    this.sessionID = String(result.sessionId ?? (method === 'session/resume' ? sessionId : '') ?? '')
    if (!this.sessionID) throw new Error(`${method} returned no session`)
    this.model = result.models?.currentModelId
    if (model) {
      const { method, params } = this.modelCall(model, effort)
      await this.call(method, params)
    }
    return this.sessionID
  }

  read(text: string): AgentEvent[] {
    let msg: Json
    try {
      msg = JSON.parse(text)
    } catch {
      return []
    }
    if (msg.method === undefined) return this.response(msg)
    if (msg.id !== undefined) return this.agentRequest(msg.id, msg.method, msg.params ?? {})
    return msg.method === 'session/update' ? this.update(msg.params?.update ?? {}) : []
  }

  user(text: string): string {
    this.promptCall = this.nextID++
    this.turnError = ''
    this.turnTotal = { input: 0, cachedInput: 0, output: 0 }
    this.callStart = Date.now()
    return line({ id: this.promptCall, method: 'session/prompt', params: { sessionId: this.sessionID, prompt: [{ type: 'text', text }] } })
  }

  configure(model: string, effort?: string): string {
    const { method, params } = this.modelCall(model, effort)
    return line({ id: this.nextID++, method, params })
  }

  answer(id: RequestID, answer: Answer): string {
    const request = this.requests.get(id)
    this.requests.delete(id)
    if (!request) return ''
    const kind = (k: string) => request.options.find((o) => o.kind === k)?.optionId as string | undefined
    const option =
      answer.type === 'allow' ? ((answer.forSession && kind('allow_always')) || kind('allow_once') || kind('allow_always')) : kind('reject_once') || kind('reject_always')
    // shortcut: ACP's reject takes no reason, so a deny's reason is dropped.
    return line({ id: request.rpcID, result: { outcome: option ? { outcome: 'selected', optionId: option } : { outcome: 'cancelled' } } })
  }

  /** ACP wants each open permission request answered `cancelled` when the prompt is cancelled. */
  interrupt(): string {
    const cancelled = [...this.requests.values()].map(({ rpcID }) => line({ id: rpcID, result: { outcome: { outcome: 'cancelled' } } }))
    this.requests.clear()
    return line({ method: 'session/cancel', params: { sessionId: this.sessionID } }) + cancelled.join('')
  }

  /**
   * The picker's models are agy's families (the `model` config option) with its thinking levels as efforts:
   * agy's model ids are `<family>-<level>`, so one `session/set_model` sets both. Without an effort, only the
   * family changes, and agy picks that family's default level.
   */
  private modelCall(model: string, effort?: string): { method: string; params: Json } {
    const sessionId = this.sessionID
    if (effort) return { method: 'session/set_model', params: { sessionId, modelId: `${model.replace(LEVEL, '')}-${effort}` } }
    if (LEVEL.test(model)) return { method: 'session/set_model', params: { sessionId, modelId: model } }
    return { method: 'session/set_config_option', params: { sessionId, configId: 'model', value: model } }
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
    // shortcut: a refused model change (configure) is dropped; the next turn runs on the old model.
    if (msg.id !== this.promptCall || !this.promptCall) return []
    return this.turnEnded(msg)
  }

  private agentRequest(rpcID: number | string, method: string, params: Json): AgentEvent[] {
    if (method !== 'session/request_permission') {
      // Includes elicitation/create (agy's ask_question): questions come through the app's ask_user tool.
      this.write(line({ id: rpcID, error: { code: -32601, message: `${method} is not supported by this client` } }))
      return []
    }
    const toolCall: Json = params.toolCall ?? {}
    const toolCallID = String(toolCall.toolCallId ?? '')
    const tool = { ...this.tools.get(toolCallID), ...toolCall }
    const options: Json[] = params.options ?? []
    // The app's own tools need no asking, as with Codex: agentd checks each call's token and scope.
    if (tool.name === 'call_mcp_tool' && tool.rawInput?.ServerName === MCP_SERVER) {
      const allow = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always')
      this.write(line({ id: rpcID, result: { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } } }))
      return []
    }
    // agy numbers its requests from 1 in each process; tool call ids stay unique across resumes.
    const id = `${toolCallID || this.promptCall}:${rpcID}`
    this.requests.set(id, { rpcID, options, toolCallID })
    return [{ type: 'request', request: { id, kind: { type: 'permission', tool: toolName(tool), summary: this.summarize(tool), inputJSON: JSON.stringify(tool.rawInput ?? {}) } } }]
  }

  private update(update: Json): AgentEvent[] {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return this.chunk(update)
      case 'tool_call':
      case 'tool_call_update':
        return [...this.closeText(), ...this.toolUpdate(update)]
      case 'usage_update':
        return this.usage(update._meta?.antigravity?.turnUsage)
      case 'config_option_update': {
        const option = (id: string) => (update.configOptions ?? []).find((o: Json) => o.id === id)?.currentValue
        const family = option('model')
        const level = option('thought_level')
        if (family) this.model = level ? `${family}-${level}` : family
        return []
      }
    }
    // agent_thought_chunk (not shown), available_commands_update, session_info_update.
    return []
  }

  private chunk(update: Json): AgentEvent[] {
    const text = String(update.content?.text ?? '')
    // Each model step has its own `step-N` id, which session/fork takes as is. Unlike Codex's, it can't be
    // marked when it doesn't end its turn: agy says so only once a tool call or the reply follows.
    const id = String(update.messageId ?? `${this.promptCall}:text`)
    const events = this.openText && this.openText.id !== id ? this.closeText() : []
    const open = (this.openText ??= { id, text: '', state: 'probe' })
    if (open.state !== 'probe') {
      if (open.state === 'error') open.text += text
      else if (text) events.push({ type: 'textDelta', id, text })
      return events
    }
    open.text += text
    const start = open.text.trimStart()
    if (start.startsWith(ERROR_TEXT)) open.state = 'error'
    else if (!ERROR_TEXT.startsWith(start)) events.push(...this.showText(open))
    return events
  }

  private showText(open: OpenText): AgentEvent[] {
    open.state = 'text'
    return [{ type: 'messageStarted', id: open.id }, { type: 'textDelta', id: open.id, text: open.text }]
  }

  /** The open message ends where anything else starts. */
  private closeText(): AgentEvent[] {
    const open = this.openText
    this.openText = undefined
    if (!open) return []
    if (open.state === 'error') {
      this.turnError = open.text.trim().replace(/^⚠\s*/, '')
      return []
    }
    if (open.state === 'probe' && !open.text.trim()) return []
    return [...(open.state === 'probe' ? this.showText(open) : []), { type: 'messageFinished', id: open.id }]
  }

  private toolUpdate(update: Json): AgentEvent[] {
    const id = String(update.toolCallId ?? '')
    if (!id) return []
    const known = this.tools.get(id)
    const tool = { ...known, ...update }
    this.tools.set(id, tool)
    const events: AgentEvent[] = []
    if (!known) events.push({ type: 'toolCallStarted', call: { id, name: toolName(tool), summary: this.summarize(tool), inputJSON: JSON.stringify(tool.rawInput ?? {}) } })
    // A request whose call moves on was answered elsewhere, or closed by agy.
    if (tool.status !== 'pending') {
      for (const [requestID, request] of this.requests) {
        if (request.toolCallID !== id) continue
        this.requests.delete(requestID)
        events.push({ type: 'requestResolved', id: requestID })
      }
    }
    if (tool.status === 'completed' || tool.status === 'failed') events.push(this.toolFinished(id, tool))
    return events
  }

  private toolFinished(id: string, tool: Json): AgentEvent {
    this.tools.delete(id)
    const result: ToolResult = { isError: tool.status !== 'completed', output: outputOf(tool) }
    const diff = result.isError ? undefined : this.diffOf((tool.content ?? []).find((c: Json) => c.type === 'diff'))
    if (diff) result.diff = diff
    return { type: 'toolCallFinished', id, result }
  }

  /** agy's turnUsage is the turn's running total: each model call is what it grew by. */
  private usage(turnUsage: Json | undefined): AgentEvent[] {
    if (!turnUsage) return [] // context size only
    const before = this.turnTotal
    this.turnTotal = tokens(turnUsage)
    const usage = { input: this.turnTotal.input - before.input, cachedInput: this.turnTotal.cachedInput - before.cachedInput, output: this.turnTotal.output - before.output }
    const ms = Date.now() - this.callStart
    this.callStart = Date.now()
    if (!usage.input && !usage.output) return []
    return [this.model ? { type: 'usage', usage, ms, model: this.model } : { type: 'usage', usage, ms }]
  }

  private turnEnded(msg: Json): AgentEvent[] {
    const events = this.closeText()
    // agy closes cancelled calls itself (its changelog); any it left open end with the turn.
    for (const [id, tool] of this.tools) events.push(this.toolFinished(id, { ...tool, status: tool.status === 'completed' ? 'completed' : 'failed' }))
    this.requests.clear()
    this.promptCall = 0
    const reason = msg.result?.stopReason
    const outcome: TurnOutcome = msg.error
      ? { type: 'failed', message: String(msg.error.message ?? 'session/prompt failed') }
      : this.turnError
        ? { type: 'failed', message: this.turnError }
        : reason === 'end_turn'
          ? { type: 'completed' }
          : reason === 'cancelled'
            ? { type: 'interrupted' }
            : { type: 'failed', message: String(reason ?? 'failed') }
    const usage = msg.result?.usage ? tokens(msg.result.usage) : this.turnTotal
    events.push(usage.input || usage.output ? { type: 'turnFinished', outcome, usage } : { type: 'turnFinished', outcome })
    return events
  }

  private path(path: unknown): string {
    const p = String(path ?? '')
    return p.startsWith(this.cwd + '/') ? relative(this.cwd, p) : p
  }

  private summarize(tool: Json): string {
    const input: Json = tool.rawInput ?? {}
    if (tool.name === 'call_mcp_tool') return JSON.stringify(input.Arguments ?? {}).slice(0, 200)
    if (typeof input.CommandLine === 'string') return input.CommandLine.split('\n')[0]!.slice(0, 200)
    const paths = (tool.locations ?? []).map((l: Json) => this.path(l.path))
    if (paths.length) return paths.join(', ')
    const path = input.Path ?? input.AbsolutePath ?? input.TargetFile
    if (path) return this.path(path)
    return String(tool.title ?? '').slice(0, 200)
  }

  /** A diff item has the new text, and the old one unless the file is new. */
  private diffOf(item: Json | undefined): FileDiff | undefined {
    if (!item || typeof item.newText !== 'string') return undefined
    const path = this.path(item.path)
    const after = splitLines(item.newText)
    if (typeof item.oldText !== 'string') return { path, unified: `@@ -0,0 +1,${after.length} @@\n${after.map((l) => '+' + l).join('\n')}\n` }
    return { path, unified: hunk(splitLines(item.oldText), after) }
  }
}

const line = (message: Json): string => jsonLine({ jsonrpc: '2.0', ...message })

/** Every input token counts, cached ones included: agy reports them apart (input + cachedRead + output = total). */
const tokens = (u: Json): TokenUsage => ({ input: (u.inputTokens ?? 0) + (u.cachedReadTokens ?? 0), cachedInput: u.cachedReadTokens ?? 0, output: u.outputTokens ?? 0 })

const toolName = (tool: Json): string =>
  tool.name === 'call_mcp_tool' && tool.rawInput?.ServerName ? `${tool.rawInput.ServerName}.${tool.rawInput.ToolName}` : String(tool.name ?? tool.kind ?? 'tool')

function outputOf(tool: Json): string {
  const text = (tool.content ?? [])
    .filter((c: Json) => c.type === 'content')
    .map((c: Json) => c.content?.text ?? '')
    .join('\n')
  if (text) return text
  if (typeof tool.rawOutput === 'string' && tool.rawOutput) return tool.rawOutput
  if (typeof tool.rawOutput?.output === 'string') return tool.rawOutput.output
  return tool.status === 'completed' ? 'Done.' : String(tool.status ?? '')
}

const splitLines = (text: string): string[] => (text === '' ? [] : text.replace(/\n$/, '').split('\n'))

/** One hunk around the changed lines, with up to 3 lines of context. */
function hunk(before: string[], after: string[]): string {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++
  const from = Math.max(0, start - 3)
  const tail = Math.min(end, 3)
  const removed = before.slice(start, before.length - end)
  const added = after.slice(start, after.length - end)
  const lines = [...before.slice(from, start).map((l) => ' ' + l), ...removed.map((l) => '-' + l), ...added.map((l) => '+' + l), ...before.slice(before.length - end, before.length - end + tail).map((l) => ' ' + l)]
  const oldCount = start - from + removed.length + tail
  const newCount = start - from + added.length + tail
  return `@@ -${oldCount ? from + 1 : from},${oldCount} +${newCount ? from + 1 : from},${newCount} @@\n${lines.join('\n')}\n`
}
