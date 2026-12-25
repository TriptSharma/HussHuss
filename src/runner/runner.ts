import type { AgentEvent, Answer, OutgoingMessage, RequestID, UserRequest } from '../core/agent/interface'
import type { CliProtocol } from '../core/agent/runner-link'

/** Events that only come in a turn: one arriving between turns means the CLI started a turn itself. */
const IN_TURN = new Set<AgentEvent['type']>(['messageStarted', 'textDelta', 'toolCallStarted'])

/**
 * The runner's state, apart from any I/O: one turn at a time with later messages queued, open
 * requests answered once from either side, and interrupts that withdraw them.
 */
export class Runner {
  private readonly queue: OutgoingMessage[] = []
  private readonly open = new Map<RequestID, UserRequest>()
  private turnRunning = false
  private stopping = false
  private cliExited = false
  /**
   * Nothing from the CLI since it was sent the running turn's message. A Stop now would reach it before
   * that turn has started, and both CLIs drop it then, so it waits for the CLI's first line (T48).
   */
  private quiet = false
  private stopHeld = false
  /** It sent the CLI a message mid-turn (T59): a turn the CLI later starts on its own is for that message. */
  private steered = false

  constructor(
    private readonly protocol: CliProtocol,
    private readonly toCli: (text: string) => void,
    private readonly emit: (event: AgentEvent) => void,
  ) {}

  /** The oldest open request: what a line typed in the pane answers. */
  get firstRequest(): UserRequest | undefined {
    return this.open.values().next().value
  }

  get isTurnRunning(): boolean {
    return this.turnRunning
  }

  cliLine(line: string): void {
    this.quiet = false
    for (const event of this.protocol.read(line)) this.dispatch(event)
    if (!this.stopHeld) return
    this.stopHeld = false
    this.toCli(this.protocol.interrupt())
  }

  send(message: OutgoingMessage): void {
    // Mid-turn, a message the CLI can read now goes straight to it, with its note on how to take it (T59).
    if (this.turnRunning && message.steer !== undefined && this.protocol.steer && !this.stopping && !this.cliExited) {
      this.steered = true
      this.emit({ type: 'userMessage', message: { text: message.text, author: message.author, midTurn: true } })
      return this.toCli(this.protocol.steer(message.steer))
    }
    this.queue.push(message)
    this.next()
  }

  /** False when the request is already answered (on the other side) or withdrawn. */
  respond(id: RequestID, answer: Answer): boolean {
    if (!this.open.has(id)) return false
    this.toCli(this.protocol.answer(id, answer))
    this.dispatch({ type: 'requestResolved', id })
    return true
  }

  /** False when no turn is running. */
  interrupt(): boolean {
    if (!this.turnRunning) return false
    if (this.quiet && !this.protocol.interruptsAnyTime) this.stopHeld = true
    else this.toCli(this.protocol.interrupt())
    for (const id of [...this.open.keys()]) this.dispatch({ type: 'requestResolved', id })
    return true
  }

  configure(model: string, effort?: string): void {
    if (!this.stopping && !this.cliExited) this.toCli(this.protocol.configure(model, effort))
  }

  stop(): void {
    this.stopping = true
  }

  /** The CLI exited: the last events. */
  exited(exitStatus: number | null, stderr: string): void {
    this.cliExited = true // queued and later messages are dropped: nothing may be written to a dead CLI
    if (this.turnRunning) this.dispatch({ type: 'turnFinished', outcome: { type: 'failed', message: 'The agent exited.' } })
    if (this.stopping) this.emit({ type: 'ended', end: { type: 'stopped' } })
    else this.emit({ type: 'ended', end: { type: 'crashed', exitStatus: exitStatus ?? undefined, message: stderr.trim() || 'The agent exited.' } })
  }

  private dispatch(event: AgentEvent): void {
    if (!this.turnRunning && this.steered && IN_TURN.has(event.type)) {
      this.turnRunning = true
      this.emit({ type: 'turnStarted' })
    }
    switch (event.type) {
      case 'request':
        this.open.set(event.request.id, event.request)
        break
      case 'requestResolved':
        if (!this.open.delete(event.id)) return // already withdrawn
        break
      case 'turnFinished':
        this.open.clear()
        this.turnRunning = false
        this.stopHeld = false // the turn it was for is over
        this.emit(event)
        return this.next()
    }
    this.emit(event)
  }

  private next(): void {
    if (this.turnRunning || this.stopping || this.cliExited) return
    const message = this.queue.shift()
    if (!message) return
    this.turnRunning = true
    this.quiet = true
    this.emit({ type: 'userMessage', message: { text: message.text, author: message.author } })
    this.emit({ type: 'turnStarted' })
    this.toCli(this.protocol.user(message.prompt ?? message.text))
  }
}
