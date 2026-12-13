import type { Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { type HubWelcome, type RunnerCommand, connectHub } from '../core/agent/runner-link'
import { jsonLine } from '../core/json-line'

/**
 * The runner's connection to agentd's hub. When agentd goes away the runner keeps going: lines are
 * buffered and sent to the next agentd once it reattaches.
 * shortcut: lines written just as agentd died are lost with its socket; acknowledge lines if that matters.
 */
export class HubLink {
  private socket?: Socket
  private readonly buffer: string[] = []
  private closing = false

  constructor(
    private readonly path: string,
    private readonly agentID: string,
    private readonly onCommand: (command: RunnerCommand) => void,
    private readonly onNotice: (notice: string) => void,
    private readonly retryMs = 1000,
  ) {}

  /** The first connection: resolves with the agent's token and, resuming, its history. */
  async open(): Promise<HubWelcome> {
    const { welcome, socket } = await connectHub(this.path, this.agentID, this.onLine)
    this.use(socket)
    return welcome
  }

  send(message: object): void {
    const line = jsonLine(message)
    if (this.socket) this.socket.write(line)
    else this.buffer.push(line)
  }

  /** Flushes and closes; no reconnecting after this. */
  end(): Promise<void> {
    this.closing = true
    return new Promise((resolve) => (this.socket ? this.socket.end(resolve) : resolve()))
  }

  private readonly onLine = (line: string) => this.onCommand(JSON.parse(line) as RunnerCommand)

  private use(socket: Socket): void {
    this.socket = socket
    socket.on('error', () => undefined) // 'close' follows
    socket.on('close', () => {
      this.socket = undefined
      if (!this.closing) void this.reconnect()
    })
    for (const line of this.buffer.splice(0)) socket.write(line)
  }

  private async reconnect(): Promise<void> {
    this.onNotice('lost the app connection; reconnecting…')
    while (!this.closing) {
      await sleep(this.retryMs)
      const link = await connectHub(this.path, this.agentID, this.onLine).catch(() => undefined)
      if (!link) continue
      if (this.closing) return void link.socket.destroy()
      this.use(link.socket)
      return this.onNotice('reconnected to the app')
    }
  }
}
