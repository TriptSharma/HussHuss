import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CONTROL_SOCKET_ENV, MCP_SERVER } from '../../control-protocol'
import { SEARCH_PATH } from '../../tmux/tmux'
import { type AgentAdapter, type AgentSession, type Capabilities, type LaunchConfig, type MessageID, type SessionRef, AgentError } from '../interface'
import { type RunnerOptions, startRunner } from '../runner-link'
import { type CodexStart, MID_TURN } from './protocol'

// Codex through agent-runner, speaking `codex app-server` (spike T05, spikes/FINDINGS.md). The runner
// speaks the protocol (./protocol.ts); this file builds the command line and how the thread opens.

export function locateCodex(): string | undefined {
  for (const dir of SEARCH_PATH) {
    try {
      accessSync(join(dir, 'codex'), constants.X_OK)
      return join(dir, 'codex')
    } catch {
      // not here
    }
  }
  return undefined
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
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex' as const
  readonly capabilities: Capabilities = new Set(['forkAtTurnEnd', 'interrupt'] as const)
  private readonly codex: string

  constructor(private readonly options: CodexOptions) {
    const codex = options.codex ?? locateCodex()
    if (!codex) throw new Error('Codex is not installed')
    this.codex = codex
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
    // Read-only: nothing can be written, so nothing needs asking (spike T05). Otherwise every command
    // that isn't known to be safe asks first.
    const policy = config.readOnly ? { sandbox: 'read-only', approvalPolicy: 'never' } : { sandbox: 'workspace-write', approvalPolicy: 'untrusted' }
    // Codex's own sub-agents (`collaboration.spawn_agent`, on by default) shadow HussHuss's spawn_agent:
    // the model picks them, and they inherit the parent's sandbox and stream into the parent's chat.
    const overrides = { mcp_servers: await this.mcpServers(), agents: { enabled: false }, ...(this.options.effort ? { model_reasoning_effort: this.options.effort } : {}) }
    start.params = {
      ...start.params,
      cwd: config.workingDirectory,
      ...policy,
      ...(config.model ? { model: config.model } : {}),
      ...(config.instructions ? { developerInstructions: config.instructions } : {}),
      config: overrides,
    }
    // Your `notify` program would run after every agent's turn.
    const cli = [this.codex, ...DISABLED_FEATURES, '-c', 'notify=[]', 'app-server']
    return startRunner(this.options, { kind: this.kind, id }, this.capabilities, config, cli, {}, start)
  }

  /**
   * Config overrides for `mcp_servers`: the user's own servers off, the app's on (DESIGN.md §4.2). They
   * go in the thread's `config` as JSON, not as `-c`: Codex splits `-c` keys at every dot, quoted or not.
   */
  private async mcpServers(): Promise<Record<string, unknown>> {
    // Listed with plugins off, as they run: a plugin's servers can't be switched off one by one.
    const { stdout } = await promisify(execFile)(this.codex, [...DISABLED_FEATURES, 'mcp', 'list', '--json']).catch(() => ({ stdout: '[]' }))
    const theirs = (JSON.parse(stdout) as { name: string; enabled?: boolean }[]).filter((server) => server.enabled !== false && server.name !== MCP_SERVER)
    const servers: Record<string, unknown> = Object.fromEntries(theirs.map((server) => [server.name, { enabled: false }]))
    const { mcp } = this.options
    if (mcp) {
      servers[MCP_SERVER] = {
        command: process.execPath,
        args: [mcp.script],
        env: { ELECTRON_RUN_AS_NODE: '1', [CONTROL_SOCKET_ENV]: mcp.socket },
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
