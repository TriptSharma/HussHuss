import { relative } from 'node:path'
import type { AgentEvent, Answer, FileDiff, MessageID, RequestID, RequestKind, TokenUsage, ToolResult, TurnOutcome } from '../interface'
import type { CliProtocol } from '../runner-link'
import { jsonLine } from '../../json-line'

// Claude Code's stream-json protocol (`claude -p --input-format stream-json --output-format
// stream-json --verbose --include-partial-messages --permission-prompt-tool stdio`), as recorded by
// the spikes in spikes/out/claude-*.jsonl. Runs inside agent-runner.

/** Tools whose calls are shown as request cards instead of tool calls. */
const REQUEST_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

/** CLI output: checked field by field where it is read. */
type Json = Record<string, any>

export class ClaudeProtocol implements CliProtocol {
  /** Message id (`<api message id>:<content block index>`) of each streaming text block, by index. */
  private openText = new Map<number, MessageID>()
  private apiMessageID = ''
  /** The model call now streaming: since when its input was ready (your message, the last tool result or call), and its model. */
  private call = { at: 0, model: undefined as string | undefined }
  private hiddenCalls = new Set<string>()
  /** Raw tool input of each open request: answers echo it back. */
  private requests = new Map<RequestID, Json>()
  private interrupting = false

  constructor(private readonly cwd: string) {}

  read(line: string): AgentEvent[] {
    let msg: Json
    try {
      msg = JSON.parse(line)
    } catch {
      return []
    }
    if (msg.parent_tool_use_id) return [] // a sub-agent's (Task tool) own conversation
    switch (msg.type) {
      case 'stream_event':
        return this.streamEvent(msg.event ?? {})
      case 'assistant':
        return this.assistant(msg.message?.content ?? [])
      case 'user':
        return this.toolResults(msg)
      case 'control_request':
        return msg.request?.subtype === 'can_use_tool' ? [this.request(msg.request_id, msg.request)] : []
      case 'control_cancel_request':
        this.requests.delete(msg.request_id)
        return [{ type: 'requestResolved', id: msg.request_id }]
      case 'result':
        return this.result(msg)
    }
    return []
  }

  user(text: string): string {
    this.call.at = Date.now()
    return line({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' })
  }

  /** Claude Code queues a message written mid-turn and reads it at its next tool call; with none left, it runs a turn for it after this one (T59). */
  steer(text: string): string {
    return this.user(text)
  }

  answer(id: RequestID, answer: Answer): string {
    const input = this.requests.get(id) ?? {}
    this.requests.delete(id)
    const response = (() => {
      switch (answer.type) {
        case 'allow':
        case 'approvePlan':
          return { behavior: 'allow', updatedInput: input }
        case 'deny':
          return { behavior: 'deny', message: answer.reason || 'The user denied this.' }
        case 'requestChanges':
          return { behavior: 'deny', message: `The user wants changes to the plan: ${answer.feedback}` }
        case 'answers': {
          const questions: Json[] = input.questions ?? []
          const answers = Object.fromEntries(questions.map((q, i) => [q.question, answer.answers[i] ?? '']))
          return { behavior: 'allow', updatedInput: { ...input, answers } }
        }
      }
    })()
    return line({ type: 'control_response', response: { subtype: 'success', request_id: id, response } })
  }

  interrupt(): string {
    this.interrupting = true
    return line({ type: 'control_request', request_id: `interrupt-${crypto.randomUUID()}`, request: { subtype: 'interrupt' } })
  }

  /** shortcut: a refusal is dropped, since the model comes from the CLI's own list; report it if one ever shows up. */
  configure(model: string, effort?: string): string {
    const request = (id: string, request: Json) => line({ type: 'control_request', request_id: `${id}-${crypto.randomUUID()}`, request })
    return request('model', { subtype: 'set_model', model }) + request('effort', { subtype: 'apply_flag_settings', settings: { effortLevel: effort ?? null } })
  }

  private streamEvent(event: Json): AgentEvent[] {
    switch (event.type) {
      case 'message_start':
        this.apiMessageID = event.message?.id ?? crypto.randomUUID()
        this.call = { at: this.call.at || Date.now(), model: event.message?.model }
        return []
      // The call's last event, with its whole usage (T61).
      case 'message_delta': {
        if (!event.usage) return []
        const { model, at } = this.call
        this.call = { at: Date.now(), model: undefined } // a call that follows at once, with no tool between, starts now
        return [{ type: 'usage', usage: tokens(event.usage), ms: Date.now() - at, ...(model ? { model } : {}) }]
      }
      case 'content_block_start': {
        if (event.content_block?.type !== 'text') return []
        const id = `${this.apiMessageID}:${event.index}`
        this.openText.set(event.index, id)
        return [{ type: 'messageStarted', id }]
      }
      case 'content_block_delta': {
        const id = this.openText.get(event.index)
        return id && event.delta?.type === 'text_delta' ? [{ type: 'textDelta', id, text: event.delta.text }] : []
      }
      case 'content_block_stop': {
        const id = this.openText.get(event.index)
        this.openText.delete(event.index)
        return id ? [{ type: 'messageFinished', id }] : []
      }
    }
    return []
  }

  private assistant(content: Json[]): AgentEvent[] {
    return content
      .filter((block) => block.type === 'tool_use')
      .flatMap((block): AgentEvent[] => {
        if (REQUEST_TOOLS.has(block.name)) {
          this.hiddenCalls.add(block.id)
          return []
        }
        const inputJSON = JSON.stringify(block.input ?? {})
        return [{ type: 'toolCallStarted', call: { id: block.id, name: block.name, summary: summarize(block.input ?? {}, this.cwd), inputJSON } }]
      })
  }

  private toolResults(msg: Json): AgentEvent[] {
    const content = msg.message?.content
    if (!Array.isArray(content)) return []
    this.call.at = Date.now() // the next model call starts from the tool's result, not from the wait for it
    return content
      .filter((block: Json) => block.type === 'tool_result' && !this.hiddenCalls.delete(block.tool_use_id))
      .map((block: Json): AgentEvent => {
        const result: ToolResult = { isError: block.is_error === true, output: textOf(block.content) }
        const diff = diffOf(msg.tool_use_result, this.cwd)
        if (diff && !result.isError) result.diff = diff
        return { type: 'toolCallFinished', id: block.tool_use_id, result }
      })
  }

  private request(id: RequestID, request: Json): AgentEvent {
    const input: Json = request.input ?? {}
    this.requests.set(id, input)
    let kind: RequestKind
    if (request.tool_name === 'AskUserQuestion') {
      const questions: Json[] = input.questions ?? []
      kind = {
        type: 'question',
        questions: questions.map((q) => ({
          text: String(q.question ?? ''),
          options: (q.options ?? []).map((o: Json) => (o.description ? { label: String(o.label), description: String(o.description) } : { label: String(o.label) })),
          multiSelect: q.multiSelect === true,
        })),
      }
    } else if (request.tool_name === 'ExitPlanMode') {
      kind = { type: 'plan', plan: String(input.plan ?? '') }
    } else {
      kind = { type: 'permission', tool: String(request.tool_name), summary: summarize(input, this.cwd), inputJSON: JSON.stringify(input) }
    }
    return { type: 'request', request: { id, kind } }
  }

  private result(msg: Json): AgentEvent[] {
    // An interrupted block gets no content_block_stop.
    const events: AgentEvent[] = [...this.openText.values()].map((id) => ({ type: 'messageFinished', id }))
    this.openText.clear()
    this.requests.clear()
    this.call = { at: 0, model: undefined } // a turn the CLI starts by itself times its first call from message_start
    this.hiddenCalls.clear()
    const interrupted = this.interrupting
    this.interrupting = false
    // API errors (an expired login, overload) end as subtype "success" with is_error set and the error as the result.
    const usage = msg.usage && tokens(msg.usage)
    const finished = (outcome: TurnOutcome): AgentEvent => (usage ? { type: 'turnFinished', outcome, usage } : { type: 'turnFinished', outcome })
    if (msg.subtype === 'success' && !msg.is_error) events.push(finished({ type: 'completed' }))
    else if (interrupted) events.push(finished({ type: 'interrupted' }))
    else {
      const message = (typeof msg.result === 'string' && msg.result) || (msg.errors ?? []).join('; ') || String(msg.subtype)
      events.push(finished({ type: 'failed', message }))
    }
    return events
  }
}

const line = jsonLine

/** One line for a collapsed tool call or permission card: the command, the file, the pattern. */
export function summarize(input: Json, cwd: string): string {
  const path = input.file_path ?? input.notebook_path ?? input.path
  if (typeof path === 'string') return path.startsWith(cwd + '/') ? relative(cwd, path) : path
  const first = [input.command, input.pattern, input.url, input.query, input.description, input.prompt].find((v) => typeof v === 'string')
  const text: string = first ?? JSON.stringify(input)
  return text.split('\n')[0]!.slice(0, 200)
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b: Json) => b.type === 'text')
    .map((b: Json) => b.text)
    .join('\n')
}

/** Edit and Write report a structured patch; a new file reports only its content. */
export function diffOf(result: unknown, cwd: string): FileDiff | undefined {
  if (!result || typeof result !== 'object') return undefined
  const r = result as Json
  if (typeof r.filePath !== 'string') return undefined
  const path = r.filePath.startsWith(cwd + '/') ? relative(cwd, r.filePath) : r.filePath
  if (Array.isArray(r.structuredPatch) && r.structuredPatch.length > 0) {
    const hunks = r.structuredPatch.map((h: Json) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${(h.lines ?? []).join('\n')}`)
    return { path, unified: hunks.join('\n') + '\n' }
  }
  if (r.type === 'create' && typeof r.content === 'string') {
    const lines = r.content.replace(/\n$/, '').split('\n')
    return { path, unified: `@@ -0,0 +1,${lines.length} @@\n${lines.map((l: string) => '+' + l).join('\n')}\n` }
  }
  return undefined
}

/** The API's usage as a TokenUsage: `input` counts every input token, cache writes and reads included. */
function tokens(u: Json): TokenUsage {
  return {
    input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    cachedInput: u.cache_read_input_tokens ?? 0,
    output: u.output_tokens ?? 0,
  }
}
