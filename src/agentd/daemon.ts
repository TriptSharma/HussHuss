import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { type Server, type Socket, connect, createServer } from 'node:net'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { type AgentAdapter, type AgentKind, type AgentSession, type Answer, AgentError, AgentStatusTracker } from '../core/agent/interface'
import { PaneView } from '../core/tmux/pane-view'
import { TmuxServer } from '../core/tmux/server'
import type { AgentInfo, Entry, UiPush, UiRequest } from '../core/ui-protocol'
import type { Store } from './store'

interface Agent {
  info: AgentInfo
  session: AgentSession
  watchers: Set<Connection>
  /** Answers given here, until their `requestResolved` records them. */
  answers: Map<string, Answer>
  /** The agent's tmux window id, when it runs in tmux. */
  window?: string
}

interface Connection {
  send(push: UiPush): void
  /** Raw terminal views by agent id. */
  terminals: Map<string, PaneView>
}

const isRunning = (agent: Agent) => agent.info.status !== 'done' && agent.info.status !== 'failed'

export interface AgentdOptions {
  adapters: Partial<Record<AgentKind, AgentAdapter>>
  /** Identifies this build: the app replaces an agentd whose stamp differs. */
  stamp: string
  onQuit: () => void
  store: Store
  /** The app's tmux server, for raw terminal views; absent without tmux. */
  tmux?: TmuxServer
}

/** agentd's core: owns the agents and serves the UI protocol (DESIGN.md §3.1). */
export class Agentd {
  private readonly agents = new Map<string, Agent>()
  private readonly connections = new Set<Connection>()
  private readonly sockets = new Set<Socket>()
  private server?: Server

  private readonly adapters: AgentdOptions['adapters']
  private readonly stamp: string
  private readonly onQuit: () => void
  private readonly store: Store
  private readonly tmux?: TmuxServer

  constructor(options: AgentdOptions) {
    this.adapters = options.adapters
    this.stamp = options.stamp
    this.onQuit = options.onQuit
    this.store = options.store
    this.tmux = options.tmux
  }

  async listen(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    if (await answers(path)) throw new Error(`agentd is already running at ${path}`)
    await rm(path, { force: true }) // a stale socket from an agentd that died
    const server = createServer((socket) => this.accept(socket))
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve))
    await chmod(path, 0o600)
    this.server = server
  }

  /** Stops listening and drops every client: server.close alone waits for them to hang up. */
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()))
  }

  /** Stops every agent: for tests and shutdown. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.agents.values()].map((agent) => agent.session.stop()))
  }

  private accept(socket: Socket): void {
    const connection: Connection = { send: (push) => void (socket.writable && socket.write(JSON.stringify(push) + '\n')), terminals: new Map() }
    this.connections.add(connection)
    this.sockets.add(socket)
    socket.on('error', () => undefined) // 'close' follows
    socket.on('close', () => {
      this.connections.delete(connection)
      this.sockets.delete(socket)
      for (const view of connection.terminals.values()) void view.close()
      for (const agent of this.agents.values()) agent.watchers.delete(connection)
    })
    connection.send({ type: 'agents', agents: this.list() })
    createInterface({ input: socket }).on('line', (line) => {
      let request: UiRequest
      try {
        request = JSON.parse(line) as UiRequest
      } catch {
        return socket.destroy() // not a UI client
      }
      this.handle(connection, request).then(
        (result) => connection.send({ type: 'reply', id: request.id, result }),
        (error: unknown) => {
          const code = error instanceof AgentError ? error.code : 'failed'
          connection.send({ type: 'reply', id: request.id, error: { code, message: error instanceof Error ? error.message : String(error) } })
        },
      )
    })
  }

  private async handle(connection: Connection, request: UiRequest): Promise<unknown> {
    switch (request.type) {
      case 'hello':
        return { stamp: this.stamp }
      case 'launch':
        return this.launch(request.kind, request.name, request.workingDirectory, request.readOnly ?? false)
      case 'send':
        return this.agent(request.agent).session.send({ text: request.text, author: 'user' })
      case 'respond': {
        const agent = this.agent(request.agent)
        // Recorded first: the session may emit requestResolved before respond returns.
        const first = !agent.answers.has(request.request)
        if (first) agent.answers.set(request.request, request.answer)
        return agent.session.respond(request.request, request.answer).catch((error: unknown) => {
          if (first) agent.answers.delete(request.request)
          throw error
        })
      }
      case 'interrupt':
        return this.agent(request.agent).session.interrupt()
      case 'stop':
        return this.agent(request.agent).session.stop()
      case 'watch': {
        const agent = this.agent(request.agent)
        agent.watchers.add(connection)
        connection.send({ type: 'backlog', agent: request.agent, entries: this.store.entries(request.agent) })
        return
      }
      case 'openTerminal': {
        const agent = this.agent(request.agent)
        if (!agent.window || !this.tmux) throw new AgentError('notSupported', `${agent.info.name} has no terminal`)
        await connection.terminals.get(request.agent)?.close()
        let view: PaneView | undefined // stays undefined if opening fails
        view = await PaneView.open(
          this.tmux,
          agent.window,
          request.cols,
          request.rows,
          (bytes) => connection.send({ type: 'terminal', agent: request.agent, data: bytes.toString('base64') }),
          () => void (view && connection.terminals.get(request.agent) === view && connection.terminals.delete(request.agent)),
        )
        connection.terminals.set(request.agent, view)
        return
      }
      case 'terminalInput':
        return connection.terminals.get(request.agent)?.input(Buffer.from(String(request.data)))
      case 'resizeTerminal':
        return connection.terminals.get(request.agent)?.resize(request.cols, request.rows)
      case 'closeTerminal': {
        const view = connection.terminals.get(request.agent)
        connection.terminals.delete(request.agent)
        return view?.close()
      }
      case 'quit':
        if ([...this.agents.values()].some(isRunning)) throw new Error('agents are still running')
        setImmediate(this.onQuit)
        return
    }
  }

  private agent(id: string): Agent {
    const agent = this.agents.get(id)
    if (!agent) throw new Error(`unknown agent ${id}`)
    return agent
  }

  private async launch(kind: AgentKind, name: string, workingDirectory: string, readOnly: boolean): Promise<AgentInfo> {
    const adapter = this.adapters[kind]
    if (!adapter) throw new AgentError('launchFailed', `${kind} is not available`)
    const id = randomUUID()
    // shortcut: the token is unused until the control socket (T15) checks it.
    const token = randomBytes(16).toString('hex')
    const session = await adapter.launch({ agentID: id, name, workingDirectory, readOnly, agentToken: token })
    const { tmux } = this
    const window = tmux && (await tmux.windows()).find((w) => w.agentID === id)?.id
    const info: AgentInfo = { id, name, kind, workingDirectory, status: 'idle', capabilities: [...adapter.capabilities] }
    if (tmux && window) info.attachCommand = `${tmux.tmux.executable} -L ${tmux.tmux.socket} attach -t ${TmuxServer.session}:${window}`
    this.store.addAgent({ id, kind, name, workingDirectory, readOnly, tmuxWindow: window, sessionRef: session.ref, token })
    const agent: Agent = { info, session, watchers: new Set(), answers: new Map(), window }
    this.agents.set(id, agent)
    this.broadcastAgents()
    void this.pump(agent)
    return info
  }

  private async pump(agent: Agent): Promise<void> {
    const tracker = new AgentStatusTracker()
    for await (const event of agent.session.events) {
      tracker.apply(event)
      const entry: Entry = { event, status: tracker.status }
      if (event.type === 'requestResolved' && agent.answers.has(event.id)) {
        entry.answer = agent.answers.get(event.id)
        agent.answers.delete(event.id)
      }
      this.store.append(agent.info.id, entry)
      for (const watcher of agent.watchers) watcher.send({ type: 'entry', agent: agent.info.id, entry })
      if (agent.info.status !== entry.status) {
        agent.info.status = entry.status
        this.store.setStatus(agent.info.id, entry.status)
        this.broadcastAgents()
      }
    }
  }

  private list(): AgentInfo[] {
    return [...this.agents.values()].map((agent) => agent.info)
  }

  private broadcastAgents(): void {
    const agents = this.list()
    for (const connection of this.connections) connection.send({ type: 'agents', agents })
  }
}

/** Whether something already serves `path`. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}
