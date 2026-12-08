import type { AgentEvent, Answer, OutgoingMessage, RequestID, UserRequest } from '../core/agent/interface'
import type { CliProtocol } from '../core/agent/runner-link'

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
    if (this.quiet) this.stopHeld = true
    else this.toCli(this.protocol.interrupt())
    for (const id of [...this.open.keys()]) this.dispatch({ type: 'requestResolved', id })
    return true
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
    this.emit({ type: 'userMessage', message })
    this.emit({ type: 'turnStarted' })
    this.toCli(this.protocol.user(message.text))
  }
}
