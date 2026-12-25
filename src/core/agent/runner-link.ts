import { chmod, rm } from 'node:fs/promises'
import { type Server, type Socket, connect, createServer } from 'node:net'
import { type Interface, createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { AsyncQueue } from '../async-queue'
import { toolSearchPath } from '../tools/current'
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
import { jsonLine } from '../json-line'

// The link between agentd and the agent-runner in each agent's tmux window (DESIGN.md §3.3). The
// runner runs the CLI and speaks its protocol; the adapter only builds the command line.
//
// Every runner connects to agentd's runner socket (the hub) and says hello with its agent id. On its
// first hello the reply carries the agent's control token, so the token is never on a command line.
// If agentd goes away the runner keeps its CLI running, buffers events and reconnects to the next
// agentd, which reattaches it (T20). Runner → agentd: one `AgentEvent` per JSON line. agentd →
// runner: `RunnerCommand`s.

/** A CLI's protocol, for the runner: stdout lines in, stdin lines out. */
export interface CliProtocol {
  /** For a CLI that picks its own session id (Codex): the handshake, resolving with that id. */
  start?(write: (line: string) => void): Promise<string>
  read(line: string): AgentEvent[]
  user(text: string): string
  /** A message for the running turn, for a CLI that reads input mid-turn (T59). Without it, messages wait for the turn to end. */
  steer?(text: string): string
  answer(id: RequestID, answer: Answer): string
  interrupt(): string
  /**
   * Its interrupt may go out before the CLI has said anything about the turn (agy: session/cancel is valid at
   * any time, and agy can stay silent for minutes while it retries). Otherwise a Stop waits for the CLI's first line (T48).
   */
  readonly interruptsAnyTime?: boolean
  /** Changes the model and effort (undefined: the default) from the next model call or turn. */
  configure(model: string, effort?: string): string
}

/**
 * The version of what agentd's helpers speak to it: this runner protocol (the hub socket) and the MCP shim's
 * control socket. Runners and shims outlive agentd and the app (T20), so after an update the old ones talk to
 * the new agentd. Raise it on any change the other side can't handle: the window then replaces an agentd of
 * another build only while no agents run (I5, src/core/agentd-handover.ts), and the hub turns away runners of another version.
 * Builds from before I5 sent no version and speak version 1.
 */
export const RUNNER_PROTOCOL = 1

/** The runner's first line on every connection. */
export interface RunnerHello {
  hello: string
  /** Its `RUNNER_PROTOCOL`; absent from runners built before I5, which speak 1. */
  protocol?: number
  /** It takes `configure`; absent from runners built before the model picker, which ignore it. */
  configures?: boolean
}

/** The hub's answer: on the runner's first connection, the token and (resuming) the history to show; nothing on a reconnect. */
export interface HubWelcome {
  token?: string
  history?: AgentEvent[]
}

/** The runner's next line after the welcome, when its protocol has a `start` handshake. */
export type RunnerStarted = { started: string } | { startFailed: string }

export type RunnerCommand =
  | { type: 'send'; message: OutgoingMessage }
  | { type: 'respond'; id: RequestID; answer: Answer }
  | { type: 'interrupt' }
  | { type: 'configure'; model: string; effort?: string }
  | { type: 'stop' }

export interface RunnerOptions {
  tmux: TmuxServer
  /** The built runner script (out/main/runner.js). It runs on this process's Node: Electron's, as plain Node. */
  script: string
  hub: RunnerHub
  /** Says why no runner may start now, or undefined when one may: agentd refuses once an update replaced its app (I5). */
  refuseStart?: () => string | undefined
}

/** A runner's connection, after its hello. */
export interface RunnerLink {
  socket: Socket
  lines: Interface
  configures: boolean
}

/** agentd's runner socket: hands each runner's connection to whoever expects that agent. */
export class RunnerHub {
  private server?: Server
  private readonly expected = new Map<string, HubWelcome & { take: (link: RunnerLink) => void }>()

  /** Keep `path` short: socket paths max out at 104 bytes. */
  constructor(readonly path: string) {}

  async listen(): Promise<void> {
    await rm(this.path, { force: true }) // a stale socket from an agentd that died; agentd checked it isn't running
    this.server = createServer((socket) => this.accept(socket))
    await new Promise<void>((resolve, reject) => this.server!.once('error', reject).listen(this.path, resolve))
    await chmod(this.path, 0o600)
  }

  close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()))
  }

  /** The next connection from `agentID`'s runner. `welcome` goes to a runner that is just starting. */
  expect(agentID: string, welcome: HubWelcome = {}): Promise<RunnerLink> {
    return new Promise((take) => this.expected.set(agentID, { ...welcome, take }))
  }

  cancel(agentID: string): void {
    this.expected.delete(agentID)
  }

  private accept(socket: Socket): void {
    socket.on('error', () => undefined) // 'close' follows
    const lines = createInterface({ input: socket }).on('error', () => undefined) // readline repeats the socket's errors, and throws if nobody listens
    const hello = (line: string) => {
      lines.off('line', hello)
      let agentID = ''
      let configures = false
      try {
        const hello = JSON.parse(line) as RunnerHello
        if ((hello.protocol ?? 1) !== RUNNER_PROTOCOL) {
          // A runner from a build this agentd can't talk to (the window shouldn't have let that happen, I5).
          console.warn(`runner of agent ${hello.hello} speaks protocol ${hello.protocol ?? 1}, not ${RUNNER_PROTOCOL}: turned away`)
          return void socket.destroy()
        }
        agentID = hello.hello
        configures = hello.configures === true
      } catch {
        // not a runner
      }
      const expected = this.expected.get(agentID)
      if (!expected) return void socket.destroy() // not (yet) known: the runner retries
      this.expected.delete(agentID)
      const { take: _, ...welcome } = expected
      socket.write(jsonLine(welcome satisfies HubWelcome))
      expected.take({ socket, lines, configures }) // synchronously, so the lines after the hello reach the session
    }
    lines.on('line', hello)
  }
}

/**
 * Connects to the hub as `agentID`'s runner and resolves with the welcome. Every later line goes to
 * `onLine`, attached as the welcome arrives: commands can follow it in the same chunk.
 */
export function connectHub(path: string, agentID: string, onLine: (line: string) => void): Promise<{ welcome: HubWelcome; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    const fail = (error: Error) => (socket.destroy(), reject(error))
    socket.on('error', fail)
    socket.once('close', () => reject(new Error('agentd closed the connection')))
    socket.once('connect', () => socket.write(jsonLine({ hello: agentID, protocol: RUNNER_PROTOCOL, configures: true } satisfies RunnerHello)))
    const lines = createInterface({ input: socket }).on('error', () => undefined) // readline repeats the socket's errors, and throws if nobody listens
    const welcome = (line: string) => {
      lines.off('line', welcome).on('line', onLine)
      socket.off('error', fail).removeAllListeners('close')
      resolve({ welcome: JSON.parse(line) as HubWelcome, socket })
    }
    lines.on('line', welcome)
  })
}

/**
 * Starts the runner in a new tmux window and resolves once it has connected back. With `start`
 * (JSON, for its protocol's handshake) it resolves once the runner reports the session id.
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
  const { tmux, hub } = options
  const refused = options.refuseStart?.()
  if (refused) throw new AgentError('launchFailed', refused)
  const linked = hub.expect(config.agentID, { token: config.agentToken, history: config.history })
  let window: string | undefined
  try {
    window = await tmux.createWindow({
      agentID: config.agentID,
      name: config.name,
      directory: config.workingDirectory,
      command: [process.execPath, options.script, '--hub', hub.path, '--agent', config.agentID, '--protocol', ref.kind, ...(start ? ['--start', JSON.stringify(start)] : []), '--', ...cli],
      // PATH per window: the tmux server keeps the environment it started with, from before a re-scan.
      environment: { ELECTRON_RUN_AS_NODE: '1', PATH: toolSearchPath(), ...environment },
    })
    const link = await Promise.race([linked, sleep(15_000).then(() => Promise.reject(new Error('the runner did not connect')))])
    // With a handshake, the runner reports the id even when it is known (resume): it is ready only then.
    const session = new RunnerSession(start ? { ...ref, id: '' } : ref, capabilities, killOnStop(tmux, window))
    session.attach(link)
    await session.started
    return session
  } catch (error) {
    hub.cancel(config.agentID)
    const pane = window ? await tmux.capture(window).catch(() => '') : ''
    if (window) await tmux.killWindow(window).catch(() => undefined)
    if (error instanceof AgentError && (error.code === 'unknownSession' || error.code === 'unknownMessage')) throw error
    throw new AgentError('launchFailed', `${String(error)}\n${pane.trim().split('\n').slice(-10).join('\n')}`)
  }
}

/**
 * The session of an agent whose runner is still running from a previous agentd: it attaches when the
 * runner reconnects, and counts as crashed if it doesn't within `timeoutMs`. `open` are the requests
 * the store still has open; the runner's buffered events close any answered meanwhile.
 */
export function reattachRunner(
  hub: RunnerHub,
  tmux: TmuxServer,
  agentID: string,
  window: string,
  ref: SessionRef,
  capabilities: Capabilities,
  open: UserRequest[],
  timeoutMs = 30_000,
): RunnerSession {
  const session = new RunnerSession(ref, capabilities, killOnStop(tmux, window), open)
  const timer = setTimeout(() => {
    hub.cancel(agentID)
    session.lost('The agent runner did not reconnect after agentd restarted.')
  }, timeoutMs)
  void hub.expect(agentID).then((link) => (clearTimeout(timer), session.attach(link)))
  return session
}

/** A stopped agent's window goes; a crashed one stays, so its pane shows what happened. */
const killOnStop = (tmux: TmuxServer, window: string) => async (end: SessionEnd) => {
  if (end.type === 'stopped') await tmux.killWindow(window).catch(() => undefined)
}

/**
 * How the CLI says resume or fork names a session it doesn't have: Codex's `thread/resume` and `thread/fork`, agy's
 * `session/resume` (-32603) and `session/fork` (-32002). agy's fork at a step it doesn't have is -32602 (G3).
 */
const startError = (message: string) =>
  /no rollout found|invalid session id|^Session not found|^Failed to read session/.test(message) ? 'unknownSession' : /has no step \S+ to fork at/.test(message) ? 'unknownMessage' : 'launchFailed'

/** agentd's side of a runner: commands written before the runner (re)connects wait for it. */
export class RunnerSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>()
  /** Settles once the session has its id: at once, or when the runner reports it. */
  readonly started: Promise<void>
  private readonly startedSignal = Promise.withResolvers<void>()
  private readonly open = new Map<RequestID, UserRequest>()
  private ended = false
  private cleaned?: Promise<void>
  private readonly endedSignal = Promise.withResolvers<void>()
  private socket?: Socket
  private configures = false
  private readonly unsent: string[] = []

  constructor(
    public ref: SessionRef,
    private readonly capabilities: Capabilities,
    private readonly cleanup: (end: SessionEnd) => Promise<void>,
    open: UserRequest[] = [],
  ) {
    for (const request of open) this.open.set(request.id, request)
    this.started = this.startedSignal.promise
    this.started.catch(() => undefined) // also seen by startRunner
    if (ref.id) this.startedSignal.resolve()
  }

  /** The runner connected: commands flow, and its lines (Codex's start report first) become events. */
  attach({ socket, lines, configures }: RunnerLink): void {
    this.socket = socket
    this.configures = configures
    lines.on('line', (line) => {
      const message = JSON.parse(line) as AgentEvent | RunnerStarted
      if ('started' in message) return void ((this.ref = { ...this.ref, id: message.started }), this.startedSignal.resolve())
      if ('startFailed' in message) return this.startedSignal.reject(new AgentError(startError(message.startFailed), message.startFailed))
      this.receive(message)
    })
    socket.on('close', () => this.lost('The agent runner disconnected.'))
    for (const line of this.unsent.splice(0)) socket.write(line)
  }

  /** The runner is gone without saying it ended. */
  lost(message: string): void {
    this.finish({ type: 'crashed', message })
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

  async configure(model: string, effort?: string): Promise<void> {
    this.assertLive()
    if (!this.configures) throw new AgentError('notSupported', 'configure')
    this.write({ type: 'configure', model, effort })
  }

  async stop(): Promise<void> {
    if (this.ended) return this.cleaned
    this.write({ type: 'stop' })
    await Promise.race([this.endedSignal.promise, sleep(10_000)])
    this.finish({ type: 'stopped' }) // the runner didn't answer in time; the cleanup kills its window
    await this.cleaned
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
    this.socket?.destroy()
    this.endedSignal.resolve()
    this.cleaned = this.cleanup(end)
  }

  private assertLive(): void {
    if (this.ended) throw new AgentError('sessionEnded')
  }

  private write(command: RunnerCommand): void {
    const line = jsonLine(command)
    if (this.socket) this.socket.write(line)
    else this.unsent.push(line)
  }
}
