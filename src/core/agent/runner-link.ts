import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { type Socket, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { AsyncQueue } from '../async-queue'
import type { TmuxServer } from '../tmux/server'
import {
  type AgentEvent,
  type AgentSession,
  type Answer,
  type Capabilities,
  type LaunchConfig,
  type OutgoingMessage,
  type RequestID,
  type SessionEnd,
  type SessionRef,
  type UserRequest,
  AgentError,
  accepts,
} from './interface'

// The link between an adapter (in agentd) and the agent-runner in the agent's tmux window
// (DESIGN.md §3.3). The runner runs the CLI and speaks its protocol; the adapter only builds the
// command line. Runner → adapter: one `AgentEvent` per JSON line. Adapter → runner: `RunnerCommand`s.

/** A CLI's protocol, for the runner: stdout lines in, stdin lines out. */
export interface CliProtocol {
  read(line: string): AgentEvent[]
  user(text: string): string
  answer(id: RequestID, answer: Answer): string
  interrupt(): string
}

export type RunnerCommand =
  | { type: 'send'; message: OutgoingMessage }
  | { type: 'respond'; id: RequestID; answer: Answer }
  | { type: 'interrupt' }
  | { type: 'stop' }

export interface RunnerOptions {
  tmux: TmuxServer
  /** The built runner script (out/main/runner.js). It runs on this process's Node: Electron's, as plain Node. */
  script: string
}

/**
 * Starts the runner in a new tmux window and resolves once it has connected back.
 * shortcut: one socket per session, served by the adapter; moves to agentd's control socket with
 * reconnects in T15/T20.
 */
export async function startRunner(
  options: RunnerOptions,
  ref: SessionRef,
  capabilities: Capabilities,
  config: LaunchConfig,
  cli: string[],
  environment: Record<string, string>,
): Promise<AgentSession> {
  const path = join(tmpdir(), `husshuss-${randomUUID().slice(0, 8)}.sock`) // short: socket paths max out at 104 bytes
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve))
  let window: string | undefined
  try {
    const connection = once(server, 'connection', { signal: AbortSignal.timeout(15_000) })
    window = await options.tmux.createWindow({
      agentID: config.agentID,
      name: config.name,
      directory: config.workingDirectory,
      command: [process.execPath, options.script, '--socket', path, '--protocol', ref.kind, '--', ...cli],
      environment: { ELECTRON_RUN_AS_NODE: '1', AGENT_TOKEN: config.agentToken, ...environment },
    })
    const [socket] = (await connection) as [Socket]
    server.close() // stops listening and removes the socket file; the connection stays
    const id = window
    // A stopped agent's window goes; a crashed one stays, so its pane shows what happened.
    return new RunnerSession(ref, capabilities, socket, async (end) => {
      if (end.type === 'stopped') await options.tmux.killWindow(id).catch(() => undefined)
    })
  } catch (error) {
    server.close()
    const pane = window ? await options.tmux.capture(window).catch(() => '') : ''
    if (window) await options.tmux.killWindow(window).catch(() => undefined)
    throw new AgentError('launchFailed', `${String(error)}\n${pane.trim().split('\n').slice(-10).join('\n')}`)
  }
}

/** The adapter's side of a runner connection. */
export class RunnerSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>()
  private readonly open = new Map<RequestID, UserRequest>()
  private ended = false
  private readonly endedSignal = Promise.withResolvers<void>()

  constructor(
    readonly ref: SessionRef,
    private readonly capabilities: Capabilities,
    private readonly socket: Socket,
    private readonly cleanup: (end: SessionEnd) => Promise<void>,
  ) {
    createInterface({ input: socket }).on('line', (line) => this.receive(JSON.parse(line) as AgentEvent))
    socket.on('error', () => undefined) // 'close' follows
    socket.on('close', () => this.finish({ type: 'crashed', message: 'The agent runner disconnected.' }))
  }

  async send(message: OutgoingMessage): Promise<void> {
    this.assertLive()
    this.write({ type: 'send', message })
  }

  async respond(id: RequestID, answer: Answer): Promise<void> {
    this.assertLive()
    const request = this.open.get(id)
    if (!request) throw new AgentError('unknownRequest', id)
    if (!accepts(request.kind, answer)) throw new AgentError('answerDoesNotMatchRequest')
    this.open.delete(id)
    this.write({ type: 'respond', id, answer })
  }

  async interrupt(): Promise<void> {
    if (!this.capabilities.has('interrupt')) throw new AgentError('notSupported', 'interrupt')
    this.assertLive()
    this.write({ type: 'interrupt' })
  }

  async stop(): Promise<void> {
    if (this.ended) return
    this.write({ type: 'stop' })
    await Promise.race([this.endedSignal.promise, sleep(10_000)])
    this.finish({ type: 'stopped' }) // the runner didn't answer in time; the cleanup kills its window
  }

  private receive(event: AgentEvent): void {
    switch (event.type) {
      case 'request':
        this.open.set(event.request.id, event.request)
        break
      case 'requestResolved':
        this.open.delete(event.id)
        break
      case 'turnFinished':
        this.open.clear()
        break
      case 'ended':
        return this.finish(event.end)
    }
    this.events.push(event)
  }

  private finish(end: SessionEnd): void {
    if (this.ended) return
    this.ended = true
    this.events.push({ type: 'ended', end })
    this.events.end()
    this.socket.destroy()
    this.endedSignal.resolve()
    void this.cleanup(end)
  }

  private assertLive(): void {
    if (this.ended) throw new AgentError('sessionEnded')
  }

  private write(command: RunnerCommand): void {
    this.socket.write(JSON.stringify(command) + '\n')
  }
}
