import { type Socket, connect } from 'node:net'
import { createInterface } from 'node:readline'
import type { AgentInfo, Entry, UiCall, UiPush } from './ui-protocol'
import { jsonLine } from './json-line'

export class UiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'UiError'
  }
}

/** The app's side of the UI protocol. */
export class UiClient {
  private nextID = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

  private constructor(
    private readonly socket: Socket,
    private readonly handlers: {
      agents(agents: AgentInfo[]): void
      backlog(agent: string, entries: Entry[]): void
      commandOutput?(agent: string, id: string, output: string): void
      entry(agent: string, entry: Entry): void
      /** Raw terminal bytes, base64-encoded. */
      terminal?(agent: string, data: string): void
      closed(): void
    },
  ) {
    createInterface({ input: socket })
      .on('line', (line) => {
        let push: UiPush
        try {
          push = JSON.parse(line) as UiPush
        } catch {
          return // a line cut off when agentd went away mid-write: 'close' follows
        }
        this.receive(push)
      })
      .on('error', () => undefined) // readline repeats the socket's errors, and throws if nobody listens
    socket.on('error', () => undefined) // 'close' follows
    socket.on('close', () => {
      for (const { reject } of this.pending.values()) reject(new UiError('disconnected', 'agentd went away'))
      this.pending.clear()
      handlers.closed()
    })
  }

  static connect(path: string, handlers: UiClient['handlers']): Promise<UiClient> {
    return new Promise((resolve, reject) => {
      const socket = connect(path)
      socket.once('error', reject)
      socket.once('connect', () => {
        socket.off('error', reject)
        resolve(new UiClient(socket, handlers))
      })
    })
  }

  call(call: UiCall): Promise<unknown> {
    const id = this.nextID++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.write(jsonLine({ ...call, id }))
    })
  }

  close(): void {
    this.socket.end()
  }

  private receive(push: UiPush): void {
    switch (push.type) {
      case 'reply': {
        const pending = this.pending.get(push.id)
        this.pending.delete(push.id)
        if (push.error) pending?.reject(new UiError(push.error.code, push.error.message))
        else pending?.resolve(push.result)
        return
      }
      case 'agents':
        return this.handlers.agents(push.agents)
      case 'backlog':
        return this.handlers.backlog(push.agent, push.entries)
      case 'commandOutput':
        return this.handlers.commandOutput?.(push.agent, push.id, push.output)
      case 'entry':
        return this.handlers.entry(push.agent, push.entry)
      case 'terminal':
        return this.handlers.terminal?.(push.agent, push.data)
    }
  }
}
