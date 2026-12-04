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
  /** For a CLI that picks its own session id (Codex): the handshake, resolving with that id. */
  start?(write: (line: string) => void): Promise<string>
  read(line: string): AgentEvent[]
  user(text: string): string
  answer(id: RequestID, answer: Answer): string
  interrupt(): string
}

/** The runner's first line, before any event, when its protocol has a `start` handshake. */
export type RunnerStarted = { started: string } | { startFailed: string }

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
 * Starts the runner in a new tmux window and resolves once it has connected back. With `start`
 * (JSON, for its protocol's handshake) it resolves once the runner reports the session id.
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
  start?: unknown,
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
      command: [process.execPath, options.script, '--socket', path, '--protocol', ref.kind, ...(start ? ['--start', JSON.stringify(start)] : []), '--', ...cli],
      environment: { ELECTRON_RUN_AS_NODE: '1', AGENT_TOKEN: config.agentToken, ...environment },
    })
    const [socket] = (await connection) as [Socket]
    server.close() // stops listening and removes the socket file; the connection stays
    const id = window
    // A stopped agent's window goes; a crashed one stays, so its pane shows what happened.
    // With a handshake, the runner reports the id even when it is known (resume): it is ready only then.
    const session = new RunnerSession(start ? { ...ref, id: '' } : ref, capabilities, socket, async (end) => {
      if (end.type === 'stopped') await options.tmux.killWindow(id).catch(() => undefined)
    })
    await session.started
    return session
  } catch (error) {
    server.close()
    const pane = window ? await options.tmux.capture(window).catch(() => '') : ''
    if (window) await options.tmux.killWindow(window).catch(() => undefined)
    if (error instanceof AgentError && error.code === 'unknownSession') throw error
    throw new AgentError('launchFailed', `${String(error)}\n${pane.trim().split('\n').slice(-10).join('\n')}`)
  }
}

/** Codex says this when `thread/resume` or `thread/fork` names a thread it doesn't have. */
const startError = (message: string) => (/no rollout found|invalid session id/.test(message) ? 'unknownSession' : 'launchFailed')

/** The adapter's side of a runner connection. */
export class RunnerSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>()
  /** Settles once the session has its id: at once, or when the runner reports it. */
  readonly started: Promise<void>
  private readonly startedSignal = Promise.withResolvers<void>()
  private readonly open = new Map<RequestID, UserRequest>()
  private ended = false
  private readonly endedSignal = Promise.withResolvers<void>()

  constructor(
    public ref: SessionRef,
    private readonly capabilities: Capabilities,
    private readonly socket: Socket,
    private readonly cleanup: (end: SessionEnd) => Promise<void>,
  ) {
    this.started = this.startedSignal.promise
    this.started.catch(() => undefined) // also seen by startRunner
    if (ref.id) this.startedSignal.resolve()
    createInterface({ input: socket }).on('line', (line) => {
      const message = JSON.parse(line) as AgentEvent | RunnerStarted
      if ('started' in message) return void ((this.ref = { ...this.ref, id: message.started }), this.startedSignal.resolve())
      if ('startFailed' in message) return this.startedSignal.reject(new AgentError(startError(message.startFailed), message.startFailed))
      this.receive(message)
    })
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
    this.startedSignal.reject(new AgentError('launchFailed', end.type === 'crashed' ? end.message : 'stopped while starting'))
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
