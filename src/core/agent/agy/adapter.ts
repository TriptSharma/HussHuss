import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTROL_SOCKET_ENV, MCP_SERVER, RUN_COMMAND } from '../../control-protocol'
import { locateTool, missingToolError } from '../../tools/current'
import { type AgentAdapter, type AgentSession, type Capabilities, type LaunchConfig, type MessageID, type ModelChoice, type SessionRef, AgentError } from '../interface'
import { askCli } from '../ask-cli'
import { type RunnerOptions, startRunner } from '../runner-link'
import { GEMINI_KEY_HOME_ENV, readGeminiKey } from './key'
import { monitorAgy } from './monitor'
import type { AgyStart } from './protocol'

// Antigravity's CLI through agent-runner, speaking `agy acp` (spike G1, spikes/FINDINGS.md). The runner speaks the
// protocol (./protocol.ts); this file builds the command line, and the settings and custom agents in the app's agy folder.

/** agy as tool discovery found it (src/core/tools). */
export function locateAgy(): string | undefined {
  return locateTool('agy')
}

/**
 * `<gemini-dir>/antigravity-cli/settings.json`, shared by every agent in the folder (G1):
 * - the API key, never your Google login, which may not drive an orchestrator;
 * - `agentMode: ""`, since unset means auto, which edits without asking;
 * - edits ask: the rule covers `write_file` and `edit_file` alike (G3). Rules must be `action(target)`,
 *   and agy ignores malformed ones without a word;
 * - the app's own tools need no asking, as with Codex: agentd checks each call's token and scope, and asks
 *   for run_command itself.
 */
export const SETTINGS = { modelProvider: 'gemini', agentMode: '', permissions: { ask: ['write_file(*)'], allow: [`mcp(${MCP_SERVER}/*)`] } }

/**
 * Custom agents (`<gemini-dir>/agents/<name>.md`, picked by name with `--agent`): agy's default agent has its
 * own sub-agent tools (invoke_subagent, swarm, …), which shadow spawn_agent and which permission rules can't
 * name; a custom agent has only the tools it lists. None has ask_question: agy sends it as elicitation, which
 * the protocol refuses, so questions go through the app's ask_user. A writer with the app's tools runs commands
 * through its run_command (DESIGN.md §4.3); the read-only agent has no tool that writes or runs anything (G3).
 */
const TOOLS = {
  writer: ['read_file', 'write_file', 'edit_file', 'search_web', 'manage_task', 'update_steps'],
  'writer-shell': ['read_file', 'write_file', 'edit_file', 'run_command', 'search_web', 'manage_task', 'update_steps'],
  reader: ['read_file', 'search_web', 'manage_task', 'update_steps'],
}
type AgentName = keyof typeof TOOLS

export const agentName = (agent: AgentName) => `${MCP_SERVER}-${agent}`

/** `skills: []` keeps any skills you have in `~/.agents`, which agy reads outside --gemini-dir, away from it. */
export const agentFile = (agent: AgentName): string =>
  `---\nname: ${agentName(agent)}\ndescription: A ${MCP_SERVER} agent${agent === 'reader' ? ' that only reads' : ''}.\ntools: [${TOOLS[agent].join(', ')}]\nskills: []\n---\n`

// agy lists MCP names but otherwise directs the model to read a schema file first.
const COMMAND_INSTRUCTIONS = [
  `For shell commands use call_mcp_tool directly with ServerName="${MCP_SERVER}", ToolName="${RUN_COMMAND.name}" and Arguments={"command":"..."}.`,
  `The schema is provided here, so skip the schema file read for this tool. ${RUN_COMMAND.description}`,
  `Arguments schema: ${JSON.stringify(RUN_COMMAND.inputSchema)}`,
].join(' ')

const LEVELS = ['low', 'medium', 'high', 'xhigh']
const LEVEL = /-(low|medium|high|xhigh)$/

export interface AgyOptions extends RunnerOptions {
  /** The `agy` executable; found on the usual paths when missing. */
  agy?: string
  /** The app's MCP shim and agentd's control socket (DESIGN.md §7); without it agents get no app tools. */
  mcp?: { script: string; socket: string }
  /** The app's own agy folder (G4): `--gemini-dir`, with the stored Gemini API key, the settings and the custom agents. */
  home: string
  /** Model and effort when the launch names none: agy's own default otherwise. */
  model?: string
  effort?: string
}

export class AgyAdapter implements AgentAdapter {
  readonly kind = 'agy' as const
  readonly label = 'Antigravity'
  readonly models = undefined
  readonly capabilities: Capabilities = new Set(['forkAtTurnEnd', 'interrupt'] as const)
  private readonly agy: string

  constructor(private readonly options: AgyOptions) {
    const agy = options.agy ?? locateAgy()
    if (!agy) throw missingToolError('agy')
    this.agy = agy
  }

  /** From a short-lived session: `agy models` takes no `--gemini-dir`, so it would read your own agy's settings. */
  async listModels(): Promise<ModelChoice[]> {
    const key = readGeminiKey(this.options.home)
    if (!key) return []
    this.writeFiles()
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } },
      { jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'gemini-api-key' } },
      { jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: tmpdir(), mcpServers: [] } },
    ]
    const models = await askCli(
      this.acp(agentName('reader'), 'models.log'),
      messages,
      (m) => {
        if ((m.id === 2 || m.id === 3) && m.error) throw new Error(String(m.error.message))
        return m.id === 3 ? (m.result?.models as AgyModels | undefined) : undefined
      },
      { GEMINI_API_KEY: key },
      30_000,
    )
    return modelChoices(models)
  }

  monitorProvider(agentID: string, notify: Parameters<typeof monitorAgy>[1]) {
    return monitorAgy(join(this.options.home, 'logs', agentID + '.log'), notify)
  }

  command(command: string) {
    // agy has no sandbox to run a single command in.
    return { summary: 'Local shell with your account permissions, outside agy’s own command checks', argv: ['/bin/zsh', '-f', '-c', command] }
  }

  launch(config: LaunchConfig): Promise<AgentSession> {
    return this.start(config, { method: 'session/new' })
  }

  resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession> {
    return this.start(config, { method: 'session/resume', sessionId: session.id }, session.id)
  }

  /**
   * agy branches after the turn holding `message` (G1); an id it doesn't have fails the start with
   * unknownMessage (runner-link). Its ids (`step-N`) don't say whether they end their turn, so a fork at a
   * mid-turn message isn't refused here: the app offers forks only at a finished turn's last message.
   */
  fork(session: SessionRef, message: MessageID, config: LaunchConfig): Promise<AgentSession> {
    if (!/^step-\d+$/.test(message)) throw new AgentError('unknownMessage', message)
    return this.start(config, { method: 'session/fork', sessionId: session.id, messageId: message })
  }

  private async start(config: LaunchConfig, start: Pick<AgyStart, 'method' | 'sessionId' | 'messageId'>, id = ''): Promise<AgentSession> {
    const { home, mcp } = this.options
    if (!readGeminiKey(home)) {
      throw new AgentError('launchFailed', 'Antigravity has no Gemini API key for HussHuss. Its agents sign in with a key of their own, not your Google account: add one on the setup screen.')
    }
    this.writeFiles()
    const agent: AgentName = config.readOnly ? 'reader' : mcp ? 'writer' : 'writer-shell'
    const model = config.model ?? this.options.model
    const effort = config.effort ?? (config.model ? undefined : this.options.effort)
    const instructions = agent === 'writer' ? [config.instructions, COMMAND_INSTRUCTIONS].filter(Boolean).join('\n\n') : config.instructions
    const spec: AgyStart = {
      ...start,
      mcpServers: this.mcpServers(config.readOnly),
      ...(instructions ? { instructions } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }
    return startRunner(this.options, { kind: this.kind, id }, this.capabilities, config, this.acp(agentName(agent), join('logs', `${config.agentID}.log`)), { [GEMINI_KEY_HOME_ENV]: home }, spec)
  }

  acp(agent: string, log: string): string[] {
    const { home } = this.options
    return [this.agy, 'acp', '--disable-telemetry', '--gemini-dir', home, '--log-file', join(home, log), '--agent', agent]
  }

  /** The settings and custom agents, the same for every agent: rewritten only when they differ, never half-written. */
  writeFiles(): void {
    const { home } = this.options
    mkdirSync(join(home, 'logs'), { recursive: true, mode: 0o700 })
    writeIfChanged(join(home, 'antigravity-cli', 'settings.json'), `${JSON.stringify(SETTINGS, null, 2)}\n`)
    for (const agent of Object.keys(TOOLS) as AgentName[]) writeIfChanged(join(home, 'agents', `${agentName(agent)}.md`), agentFile(agent))
  }

  /** The app's server (DESIGN.md §4.2), as ACP's stdio entry. */
  private mcpServers(readOnly: boolean): unknown[] {
    const { mcp } = this.options
    if (!mcp) return []
    const env = { ELECTRON_RUN_AS_NODE: '1', HUSSHUSS_COMMANDS: readOnly ? '0' : '1', [CONTROL_SOCKET_ENV]: mcp.socket }
    // The token is not here: the shim inherits AGENT_TOKEN from agy, and command lines are visible to every user.
    return [{ name: MCP_SERVER, command: process.execPath, args: [mcp.script], env: Object.entries(env).map(([name, value]) => ({ name, value })) }]
  }
}

function writeIfChanged(path: string, content: string): void {
  try {
    if (readFileSync(path, 'utf8') === content) return
  } catch {
    // not there yet
  }
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, content)
  renameSync(temp, path) // an agy starting meanwhile reads the old file or the new one
}

/** session/new's `models`. */
export interface AgyModels {
  availableModels?: { modelId: string; name?: string }[]
  currentModelId?: string
}

/** agy's ids are `<family>-<level>`: the picker shows each family once, with its levels as efforts (G2). */
export function modelChoices(models: AgyModels | undefined): ModelChoice[] {
  const families = new Map<string, ModelChoice>()
  const current = models?.currentModelId
  for (const { modelId, name } of models?.availableModels ?? []) {
    const family = modelId.replace(LEVEL, '')
    const level = LEVEL.exec(modelId)?.[1]
    let choice = families.get(family)
    if (!choice) {
      choice = { id: family, label: family, efforts: [] }
      families.set(family, choice)
    }
    if (name && choice.label === family) choice.label = name.replace(/\s*\([^)]*\)$/, '') // "Gemini 4 Neon (High)"
    if (level) choice.efforts = LEVELS.filter((l) => l === level || choice!.efforts.includes(l))
    if (current && current.replace(LEVEL, '') === family) {
      choice.isDefault = true
      const currentLevel = LEVEL.exec(current)?.[1]
      if (currentLevel) choice.defaultEffort = currentLevel
    }
  }
  return [...families.values()]
}
