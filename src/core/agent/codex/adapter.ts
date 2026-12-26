import { execFile } from 'node:child_process'
import { accessSync, constants, copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { CONTROL_SOCKET_ENV, MCP_SERVER, RUN_COMMAND } from '../../control-protocol'
import { locateTool, missingToolError } from '../../tools/current'
import { type AgentAdapter, type AgentSession, type Capabilities, type LaunchConfig, type MessageID, type ModelChoice, type SessionRef, AgentError } from '../interface'
import { askCli } from '../ask-cli'
import { type RunnerOptions, startRunner } from '../runner-link'
import { type CodexStart, MID_TURN } from './protocol'

// Codex through agent-runner, speaking `codex app-server` (spike T05, spikes/FINDINGS.md). The runner
// speaks the protocol (./protocol.ts); this file builds the command line and how the thread opens.

/** codex as tool discovery found it (src/core/tools), including npm installs under nvm, Volta or fnm. */
export function locateCodex(): string | undefined {
  return locateTool('codex')
}

/**
 * Apps and plugins bring their own MCP servers (ChatGPT connectors, computer use). `multi_agent_v2`
 * would keep Codex's own sub-agent tools on despite `agents.enabled = false` (see `start`). Your hooks
 * and memories stay off too (DESIGN.md §9 Q7, T46).
 */
const DISABLED_FEATURES = ['--disable', 'apps', '--disable', 'plugins', '--disable', 'multi_agent_v2', '--disable', 'hooks', '--disable', 'memories']

export interface CodexOptions extends RunnerOptions {
  /** The `codex` executable; found on the usual paths when missing. */
  codex?: string
  /** Reasoning effort for every turn, e.g. "low"; Codex's own default when missing. */
  effort?: string
  /** The app's MCP shim and agentd's control socket (DESIGN.md §7); without it agents get no app tools. */
  mcp?: { script: string; socket: string }
  /**
   * The app's own Codex folder (CODEX_HOME), with its own login (T46): your `~/.codex` holds your
   * AGENTS.md, config and MCP servers, and would collect the agents' chats and trust entries. Codex's
   * own folder, with all of that, when undefined (the opt-in real-agent tests). Not optional, so that
   * leaving it out by accident doesn't compile.
   */
  home: string | undefined
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex' as const
  readonly label = 'Codex'
  // shortcut: spawn_agent gets no list, so any model name goes to Codex as given; use `listModels` there if agents pick wrong names.
  readonly models = undefined
  readonly capabilities: Capabilities = new Set(['forkAtTurnEnd', 'interrupt'] as const)
  private readonly codex: string

  constructor(private readonly options: CodexOptions) {
    const codex = options.codex ?? locateCodex()
    if (!codex) throw missingToolError('codex')
    this.codex = codex
  }

  async listModels(): Promise<ModelChoice[]> {
    if (!(await this.signedIn())) return [] // signed out, it lists its built-in models anyway
    const messages = [{ id: 1, method: 'initialize', params: { clientInfo: { name: MCP_SERVER, version: '0.1.0' } } }, { method: 'initialized' }, { id: 2, method: 'model/list', params: {} }]
    const models = await askCli(this.appServer(), messages, (m) => {
      if (m.id !== 2) return undefined
      if (m.error) throw new Error(String(m.error.message))
      return m.result.data as { id: string; displayName: string; description?: string; isDefault?: boolean; supportedReasoningEfforts: { reasoningEffort: string }[]; defaultReasoningEffort: string }[]
    }, this.environment())
    return models.map((m) => ({
      id: m.id,
      label: m.displayName,
      note: m.description,
      efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
      defaultEffort: m.defaultReasoningEffort,
      ...(m.isDefault ? { isDefault: true } : {}),
    }))
  }

  private environment(): Record<string, string> {
    return this.options.home ? { CODEX_HOME: this.options.home } : {}
  }

  private signedIn(): Promise<boolean> {
    return promisify(execFile)(this.codex, ['login', 'status'], { env: { ...process.env, ...this.environment() } }).then(() => true, () => false)
  }

  /** Your `notify` program would run after every agent's turn. */
  private appServer(managedShell = false): string[] {
    return [this.codex, ...DISABLED_FEATURES, ...(managedShell ? ['--disable', 'shell_tool', '--disable', 'unified_exec'] : []), '-c', 'notify=[]', 'app-server']
  }

  command(command: string) {
    return {
      summary: 'Codex workspace sandbox',
      argv: [this.codex, 'sandbox', '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=false', '--', '/bin/zsh', '-f', '-c', command],
      env: this.environment(),
    }
  }

  launch(config: LaunchConfig): Promise<AgentSession> {
    return this.start(config, { method: 'thread/start', params: {} })
  }

  resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession> {
    return this.start(config, { method: 'thread/resume', params: { threadId: session.id } }, session.id)
  }

  async fork(session: SessionRef, message: MessageID, config: LaunchConfig): Promise<AgentSession> {
    // Message ids are `<turn id>:<item id>`, marked when the message doesn't end its turn (./protocol.ts).
    const [turnID, itemID] = message.split(':')
    if (!turnID || !itemID) throw new AgentError('unknownMessage', message)
    if (message.endsWith(MID_TURN)) throw new AgentError('forkPointNotSupported', message)
    return this.start(config, { method: 'thread/fork', params: { threadId: session.id, lastTurnId: turnID } })
  }

  private async start(config: LaunchConfig, start: CodexStart, id = ''): Promise<AgentSession> {
    const { home } = this.options
    if (home) {
      if (!(await this.signedIn())) throw new AgentError('launchFailed', `Codex isn't signed in for HussHuss. Its agents have their own Codex login, apart from yours. Sign in once by running this in a terminal:\n\nCODEX_HOME='${home}' codex login`)
      const thread = (start.params as { threadId?: string }).threadId
      if (thread) adoptThread(thread, home)
    }
    // Read-only: nothing can be written, so nothing needs asking (spike T05). Otherwise every command
    // that isn't known to be safe asks first.
    const policy = config.readOnly ? { sandbox: 'read-only', approvalPolicy: 'never' } : { sandbox: 'workspace-write', approvalPolicy: 'untrusted' }
    // Codex's own sub-agents (`collaboration.spawn_agent`, on by default) shadow HussHuss's spawn_agent:
    // the model picks them, and they inherit the parent's sandbox and stream into the parent's chat.
    const effort = config.effort ?? this.options.effort
    const overrides = { mcp_servers: this.mcpServers(config.readOnly), agents: { enabled: false }, ...(effort ? { model_reasoning_effort: effort } : {}) }
    const commands = !!this.options.mcp && !config.readOnly
    const instructions = commands
      ? [config.instructions, `For shell commands in functions.exec, call directly without an ALL_TOOLS lookup: text((await tools.mcp__${MCP_SERVER}__${RUN_COMMAND.name}({command: "..."})).content). ${RUN_COMMAND.description} Input: ${JSON.stringify(RUN_COMMAND.inputSchema)}`].filter(Boolean).join('\n\n')
      : config.instructions
    start.params = {
      ...start.params,
      cwd: config.workingDirectory,
      ...policy,
      ...(config.model ? { model: config.model } : {}),
      ...(instructions ? { developerInstructions: instructions } : {}),
      config: overrides,
    }
    return startRunner(this.options, { kind: this.kind, id }, this.capabilities, config, this.appServer(commands), this.environment(), start)
  }

  /**
   * Config overrides for `mcp_servers`: the app's server (DESIGN.md §4.2). Your own servers are in your
   * `~/.codex`, which agents don't read (T46). They go in the thread's `config` as JSON, not as `-c`:
   * Codex splits `-c` keys at every dot, quoted or not.
   */
  private mcpServers(readOnly: boolean): Record<string, unknown> {
    const servers: Record<string, unknown> = {}
    const { mcp } = this.options
    if (mcp) {
      servers[MCP_SERVER] = {
        command: process.execPath,
        args: [mcp.script],
        env: { ELECTRON_RUN_AS_NODE: '1', HUSSHUSS_COMMANDS: readOnly ? '0' : '1', [CONTROL_SOCKET_ENV]: mcp.socket },
        // The token is not here: the shim inherits AGENT_TOKEN, and command lines are visible to every user.
        env_vars: ['AGENT_TOKEN'],
        tool_timeout_sec: 1860, // wait_for_agent may wait up to 30 minutes
        // The app's own tools need no approval, as with Claude Code's --allowedTools: agentd checks each
        // call's token and scope. A read-only agent (approval policy never) can't call them otherwise.
        default_tools_approval_mode: 'approve',
      }
    }
    return servers
  }
}

/**
 * Chats from before agents had their own Codex folder are in yours (T46): one is copied over the first
 * time it resumes or forks, to the same place under `sessions`, where Codex finds it by its id.
 */
export function adoptThread(thread: string, home: string, yours = process.env.CODEX_HOME ?? join(homedir(), '.codex')): void {
  const find = (codexHome: string) => {
    try {
      return (readdirSync(join(codexHome, 'sessions'), { recursive: true }) as string[]).find((path) => path.endsWith(`-${thread}.jsonl`))
    } catch {
      return undefined // no chats there
    }
  }
  if (find(home)) return
  const path = find(yours)
  if (!path) return // Codex then reports it unknown
  mkdirSync(dirname(join(home, 'sessions', path)), { recursive: true })
  copyFileSync(join(yours, 'sessions', path), join(home, 'sessions', path))
}
