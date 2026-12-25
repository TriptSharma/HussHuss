import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { AsyncQueue } from '../async-queue'
import { MCP_SERVER } from '../control-protocol'
import {
  type AgentAdapter,
  type AgentEvent,
  type AgentSession,
  type Answer,
  type Capabilities,
  type Capability,
  type LaunchConfig,
  type MessageID,
  type ModelChoice,
  type OutgoingMessage,
  type RequestID,
  type RequestKind,
  type SessionRef,
  type ToolCall,
  type TurnOutcome,
  type UserRequest,
  AgentError,
  accepts,
  canFork,
} from './interface'

export type AppToolCaller = (token: string, tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>

/**
 * An in-process agent for tests and UI work. It follows the agent contract and reacts to the first
 * word of each message:
 *
 * | Message           | Behaviour                                                       |
 * |-------------------|-----------------------------------------------------------------|
 * | `reply <words>`   | replies with the words                                          |
 * | `tool`            | two messages around a Write tool call that creates `note.txt`   |
 * | `permission`      | a Write tool call that waits for permission                     |
 * | `question`        | asks which colour (red, blue), then replies with the answer     |
 * | `plan`            | asks to approve a plan                                          |
 * | `slow`            | streams 50 chunks over about 2 seconds                          |
 * | `remember <word>` | replies OK                                                      |
 * | `model`           | replies with the model and effort it runs                      |
 * | `recall`          | replies with every remembered word in its history              |
 * | `call <tool> <json>` | calls one of the app's tools through `callTool`, as the MCP shim would |
 * | anything else     | replies `echo: <message>`                                       |
 */
export class FakeAgentAdapter implements AgentAdapter {
  readonly kind = 'fake' as const
  readonly label = 'Fake'
  readonly models = [
    { id: 'fake-1', note: 'the default' },
    { id: 'fake-small', note: 'for tests of a picked model' },
  ]
  readonly capabilities: Capabilities
  private readonly transcripts = new Map<string, FakeEntry[]>()

  constructor(
    capabilities: Iterable<Capability> = ['forkAtAnyMessage', 'planApproval', 'builtInQuestions', 'interrupt', 'steer'],
    /** For `call`: reaches agentd's control socket with the agent's token. */
    private readonly callTool?: AppToolCaller,
  ) {
    this.capabilities = new Set(capabilities)
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      { id: 'fake-1', label: 'Fake 1', isDefault: true, efforts: ['low', 'high'] },
      { id: 'fake-small', label: 'Fake small', efforts: [] },
    ]
  }

  async launch(config: LaunchConfig): Promise<AgentSession> {
    return this.open({ kind: this.kind, id: randomUUID() }, config, [])
  }

  async resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession> {
    const history = this.transcripts.get(session.id)
    if (!history) throw new AgentError('unknownSession', session.id)
    return this.open(session, config, history)
  }

  async fork(session: SessionRef, message: MessageID, config: LaunchConfig): Promise<AgentSession> {
    if (!canFork(this.capabilities)) throw new AgentError('notSupported', 'fork')
    const history = this.transcripts.get(session.id)
    if (!history) throw new AgentError('unknownSession', session.id)
    const index = history.findIndex((entry) => entry.messageID === message)
    if (index < 0) throw new AgentError('unknownMessage', message)
    if (!this.capabilities.has('forkAtAnyMessage') && !history[index]?.endsTurn) {
      throw new AgentError('forkPointNotSupported', message)
    }
    return this.open({ kind: this.kind, id: randomUUID() }, config, history.slice(0, index + 1))
  }

  private open(ref: SessionRef, config: LaunchConfig, history: FakeEntry[]): AgentSession {
    const copy = history.map((entry) => ({ ...entry }))
    this.transcripts.set(ref.id, copy)
    return new FakeSession(ref, config, this.capabilities, copy, (entries) => this.transcripts.set(ref.id, entries), this.callTool)
  }
}

interface FakeEntry {
  text: string
  /** Missing for user messages. */
  messageID?: MessageID
  endsTurn?: boolean
}

interface Pending {
  request: UserRequest
  resolve: (answer: Answer) => void
  reject: (error: Error) => void
}

class FakeSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>()
  private readonly queue: OutgoingMessage[] = []
  private readonly open = new Map<RequestID, Pending>()
  private turn?: AbortController
  private ended = false
  /** What it read mid-turn in the running turn. */
  private steered: string[] = []
  private picked: { model?: string; effort?: string }

  constructor(
    readonly ref: SessionRef,
    private readonly config: LaunchConfig,
    private readonly capabilities: Capabilities,
    private readonly history: FakeEntry[],
    private readonly save: (history: FakeEntry[]) => void,
    private readonly callTool?: AppToolCaller,
  ) {
    this.picked = { model: config.model, effort: config.effort }
  }

  async configure(model: string, effort?: string): Promise<void> {
    if (this.ended) throw new AgentError('sessionEnded')
    this.picked = { model, effort }
  }

  async send(message: OutgoingMessage): Promise<void> {
    if (this.ended) throw new AgentError('sessionEnded')
    // Mid-turn it reads a message now, like Claude Code at its next step (T59): the turn ends saying what it read.
    if (this.turn && message.steer !== undefined && this.capabilities.has('steer')) {
      this.steered.push(message.text)
      return this.emit({ type: 'userMessage', message: { text: message.text, author: message.author, midTurn: true } })
    }
    this.queue.push(message)
    this.startNextTurn()
  }

  async respond(request: RequestID, answer: Answer): Promise<void> {
    if (this.ended) throw new AgentError('sessionEnded')
    const pending = this.open.get(request)
    if (!pending) throw new AgentError('unknownRequest', request)
    if (!accepts(pending.request.kind, answer)) throw new AgentError('answerDoesNotMatchRequest')
    this.open.delete(request)
    this.emit({ type: 'requestResolved', id: request })
    pending.resolve(answer)
  }

  async interrupt(): Promise<void> {
    if (!this.capabilities.has('interrupt')) throw new AgentError('notSupported', 'interrupt')
    if (this.ended) throw new AgentError('sessionEnded')
    this.cancelTurn()
  }

  async stop(): Promise<void> {
    if (this.ended) return
    this.cancelTurn()
    this.ended = true
    this.emit({ type: 'ended', end: { type: 'stopped' } })
    this.events.end()
  }

  private emit(event: AgentEvent): void {
    this.events.push(event)
  }

  private cancelTurn(): void {
    this.turn?.abort()
    for (const [id, pending] of this.open) {
      this.emit({ type: 'requestResolved', id })
      pending.reject(new Error('interrupted'))
    }
    this.open.clear()
  }

  private startNextTurn(): void {
    const message = this.queue[0]
    if (this.turn || !message || this.ended) return
    this.queue.shift()
    this.turn = new AbortController()
    void this.run(message, this.turn.signal)
  }

  private async run(message: OutgoingMessage, signal: AbortSignal): Promise<void> {
    this.steered = []
    const { prompt, ...shown } = message
    this.emit({ type: 'userMessage', message: shown })
    this.history.push({ text: prompt ?? message.text })
    this.emit({ type: 'turnStarted' })
    let outcome: TurnOutcome
    try {
      await this.script(prompt ?? message.text, signal)
      for (const text of this.steered.splice(0)) await this.say(`Also read: ${text}`, signal)
      outcome = { type: 'completed' }
    } catch (error) {
      outcome = signal.aborted ? { type: 'interrupted' } : { type: 'failed', message: String(error) }
    }
    const last = this.history.findLast((entry) => entry.messageID !== undefined)
    if (last) last.endsTurn = true
    this.save(this.history)
    // One model call's worth, so the app's token counts can be tested (T61).
    if (outcome.type === 'completed') this.emit({ type: 'usage', usage: { input: 1000, cachedInput: 800, output: 50 }, ms: 5, model: 'fake-1' })
    this.emit({ type: 'turnFinished', outcome })
    this.turn = undefined
    this.startNextTurn()
  }

  private async script(text: string, signal: AbortSignal): Promise<void> {
    const [command = '', ...rest] = text.split(' ')
    const argument = rest.join(' ')
    switch (command.toLowerCase()) {
      case 'reply':
        return this.say(argument, signal)
      case 'tool': {
        await this.say('Writing note.txt.', signal)
        const call = this.startWrite(signal)
        await this.finishWrite(call, signal)
        return this.say('Wrote note.txt.', signal)
      }
      case 'permission': {
        const call = this.startWrite(signal)
        const answer = await this.ask({ type: 'permission', tool: call.name, summary: call.summary, inputJSON: call.inputJSON }, signal)
        if (answer.type === 'deny') {
          this.emit({ type: 'toolCallFinished', id: call.id, result: { isError: true, output: answer.reason ?? 'Denied by the user.' } })
          return this.say('Permission denied.', signal)
        }
        await this.finishWrite(call, signal)
        return this.say('Permission granted, wrote note.txt.', signal)
      }
      case 'question':
        if (!this.capabilities.has('builtInQuestions')) break
        {
          const options = [{ label: 'red' }, { label: 'blue' }]
          const answer = await this.ask({ type: 'question', questions: [{ text: 'Which colour?', options, multiSelect: false }] }, signal)
          if (answer.type === 'answers') return this.say(`You chose ${answer.answers.join(', ')}.`, signal)
        }
        return
      case 'plan':
        if (!this.capabilities.has('planApproval')) break
        {
          let plan = '1. Write note.txt\n2. Check it'
          for (;;) {
            const answer = await this.ask({ type: 'plan', plan }, signal)
            if (answer.type !== 'requestChanges') break
            plan += `\n(revised: ${answer.feedback})`
          }
        }
        return this.say('Plan approved.', signal)
      case 'slow':
        return this.say(Array.from({ length: 50 }, (_, i) => i + 1).join(' '), signal, 40)
      case 'model':
        return this.say(`${this.picked.model ?? 'default'} ${this.picked.effort ?? 'default'}`, signal)
      case 'remember':
        return this.say('OK', signal)
      case 'call': {
        if (!this.callTool) break
        const [tool = '', ...json] = rest
        const call = { id: randomUUID(), name: `mcp__${MCP_SERVER}__${tool}`, summary: tool, inputJSON: json.join(' ') || '{}' }
        this.emit({ type: 'toolCallStarted', call })
        // An interrupt cancels the call, as the CLIs do: its answer, if it comes, is dropped.
        const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }))
        const reply = await Promise.race([this.callTool(this.config.agentToken, tool, JSON.parse(call.inputJSON) as Record<string, unknown>), aborted])
        return this.emit({ type: 'toolCallFinished', id: call.id, result: { isError: reply.isError ?? false, output: reply.text } })
      }
      case 'recall': {
        const words = this.history
          .filter((entry) => entry.messageID === undefined && entry.text.toLowerCase().startsWith('remember '))
          .map((entry) => entry.text.slice('remember '.length))
        return this.say(words.length > 0 ? words.join(' ') : 'Nothing to recall.', signal)
      }
    }
    return this.say(`echo: ${text}`, signal)
  }

  private async say(text: string, signal: AbortSignal, chunkDelay = 2): Promise<void> {
    const id = randomUUID()
    this.emit({ type: 'messageStarted', id })
    this.history.push({ text, messageID: id })
    const words = text.split(' ')
    for (const [i, word] of words.entries()) {
      await sleep(chunkDelay, undefined, { signal })
      this.emit({ type: 'textDelta', id, text: i < words.length - 1 ? word + ' ' : word })
    }
    this.emit({ type: 'messageFinished', id })
  }

  private startWrite(signal: AbortSignal): ToolCall {
    signal.throwIfAborted()
    const call = { id: randomUUID(), name: 'Write', summary: 'note.txt', inputJSON: '{"file_path":"note.txt","content":"hi\\n"}' }
    this.emit({ type: 'toolCallStarted', call })
    return call
  }

  private async finishWrite(call: ToolCall, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.config.readOnly) {
      this.emit({ type: 'toolCallFinished', id: call.id, result: { isError: true, output: 'This agent is read-only.' } })
      return
    }
    await writeFile(join(this.config.workingDirectory, 'note.txt'), 'hi\n')
    const diff = { path: 'note.txt', unified: '@@ -0,0 +1 @@\n+hi\n' }
    this.emit({ type: 'toolCallFinished', id: call.id, result: { isError: false, output: '', diff } })
  }

  private ask(kind: RequestKind, signal: AbortSignal): Promise<Answer> {
    signal.throwIfAborted()
    const request = { id: randomUUID(), kind }
    return new Promise((resolve, reject) => {
      this.open.set(request.id, { request, resolve, reject })
      this.emit({ type: 'request', request })
    })
  }
}
