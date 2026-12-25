import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CONTROL_SOCKET_ENV, MCP_SERVER } from '../../control-protocol'
import { locateTool, missingToolError } from '../../tools/current'
import {
  type AgentAdapter,
  type AgentSession,
  type Capabilities,
  type LaunchConfig,
  type MessageID,
  type ModelChoice,
  type SessionRef,
  AgentError,
} from '../interface'
import { askCli } from '../ask-cli'
import { type RunnerOptions, startRunner } from '../runner-link'

// Claude Code through agent-runner in stream-json mode (spike T04, spikes/FINDINGS.md). The runner
// speaks the protocol (./protocol.ts); this file only builds the command line.

const BASE_ARGS = [
  '-p',
  '--output-format', 'stream-json',
  '--input-format', 'stream-json',
  '--verbose',
  '--include-partial-messages',
  // Only the project's settings, and no MCP servers but the app's: claude.ai connectors load otherwise.
  '--setting-sources', 'project',
  '--strict-mcp-config',
  '--permission-mode', 'manual',
  '--permission-prompt-tool', 'stdio',
]

/**
 * Keeps your own instruction files and Claude Code memory out (DESIGN.md §9 Q7, T46). `--setting-sources project`
 * already skips your settings, hooks, skills, plugins and agents, but CLAUDE.md files are read in every folder above
 * the agent's, and worktrees live under your home, where ~/.claude/CLAUDE.md is one of them.
 */
const ISOLATION = JSON.stringify({ autoMemoryEnabled: false, claudeMdExcludes: [join(homedir(), '.claude/**'), join(homedir(), '*.md')] })

/** Removes the write tools entirely (spike T04); asking the user writes nothing. */
const READ_ONLY_TOOLS = 'Read,Grep,Glob,AskUserQuestion'

/** claude as tool discovery found it (src/core/tools), including ~/.local/bin, ~/.claude/local and npm installs. */
export function locateClaude(): string | undefined {
  return locateTool('claude')
}

export interface ClaudeCodeOptions extends RunnerOptions {
  /** The `claude` executable; found on the usual paths when missing. */
  claude?: string
  /** For launch configs that name no model. */
  defaultModel?: string
  /** The app's MCP shim and agentd's control socket (DESIGN.md §7); without it agents get no app tools. */
  mcp?: { script: string; socket: string }
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly kind = 'claude-code' as const
  readonly label = 'Claude Code'
  /** The aliases `claude --model` takes, which follow each family's latest model. */
  readonly models = [
    { id: 'opus', note: 'most capable, slowest and costliest: hard design, tricky bugs, careful review' },
    { id: 'sonnet', note: 'balanced: most coding' },
    { id: 'haiku', note: 'fastest and cheapest: S tasks, searches, summaries' },
  ]
  readonly capabilities: Capabilities = new Set(['forkAtAnyMessage', 'planApproval', 'builtInQuestions', 'interrupt', 'steer'] as const)
  private readonly claude: string

  constructor(private readonly options: ClaudeCodeOptions) {
    const claude = options.claude ?? locateClaude()
    if (!claude) throw missingToolError('claude')
    this.claude = claude
  }

  async listModels(): Promise<ModelChoice[]> {
    const ask = { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }
    return modelsIn(await askCli([this.claude, ...BASE_ARGS, '--no-session-persistence'], [ask], (m) => (m.type === 'control_response' ? (m.response.response as Initialized) : undefined)))
  }

  launch(config: LaunchConfig): Promise<AgentSession> {
    const id = randomUUID()
    return this.start(id, config, ['--session-id', id])
  }

  async resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession> {
    if (!transcriptOf(session.id)) throw new AgentError('unknownSession', `Claude Code has no saved conversation ${session.id}`)
    return this.start(session.id, config, ['--resume', session.id])
  }

  async fork(session: SessionRef, message: MessageID, config: LaunchConfig): Promise<AgentSession> {
    const transcript = transcriptOf(session.id)
    if (!transcript) throw new AgentError('unknownSession', `Claude Code has no saved conversation ${session.id}`)
    const entry = await entryOf(transcript, message)
    if (!entry) throw new AgentError('unknownMessage', message)
    const id = randomUUID()
    // `--resume-session-at` is hidden from `claude --help` (spike T06).
    return this.start(id, config, ['--resume', session.id, '--resume-session-at', entry, '--fork-session', '--session-id', id])
  }

  command(command: string) {
    return { summary: 'Local shell with your account permissions, outside Claude’s shell checks', argv: ['/bin/zsh', '-f', '-c', command] }
  }

  private start(id: string, config: LaunchConfig, sessionArgs: string[]): Promise<AgentSession> {
    const args = [...BASE_ARGS, '--settings', ISOLATION, ...sessionArgs]
    const model = config.model ?? this.options.defaultModel
    if (model) args.push('--model', model)
    if (config.effort) args.push('--effort', config.effort)
    if (config.readOnly) args.push('--tools', READ_ONLY_TOOLS)
    // Claude Code's own sub-agents (Task, named Agent in newer versions) are hidden from the app and cost the same tokens: spawn_agent replaces them (T62).
    else args.push('--disallowedTools', 'Task', 'Agent', ...(this.options.mcp ? ['Bash', 'PowerShell'] : []))
    if (config.instructions) args.push('--append-system-prompt', config.instructions)
    const { mcp } = this.options
    if (mcp) {
      // The token is not here: the shim inherits AGENT_TOKEN, and command lines are visible to every user.
      const server = { command: process.execPath, args: [mcp.script], env: { ELECTRON_RUN_AS_NODE: '1', HUSSHUSS_COMMANDS: config.readOnly ? '0' : '1', [CONTROL_SOCKET_ENV]: mcp.socket } }
      args.push('--mcp-config', JSON.stringify({ mcpServers: { [MCP_SERVER]: server } }), '--allowedTools', `mcp__${MCP_SERVER}`)
    }
    return startRunner(this.options, { kind: this.kind, id }, this.capabilities, config, [this.claude, ...args], {
      CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL: '1',
      MCP_TOOL_TIMEOUT: String(31 * 60 * 1000), // wait_for_agent may wait up to 30 minutes
    })
  }
}

/** What `initialize` answers, as far as the models need it. */
export interface Initialized {
  account?: { tokenSource?: string }
  models?: { value: string; resolvedModel?: string; displayName: string; description?: string; supportedEffortLevels?: string[] }[]
}

/** The models `initialize` lists. Its "default" entry only marks the model it stands for, unless that one isn't listed by name. */
export function modelsIn({ account, models = [] }: Initialized): ModelChoice[] {
  if (account?.tokenSource === 'none') return [] // signed out, it lists a few models anyway
  const standsFor = models.find((m) => m.value === 'default')
  const byName = models.filter((m) => m !== standsFor)
  const isDefault = (standsFor?.resolvedModel && byName.find((m) => m.resolvedModel === standsFor.resolvedModel)) || standsFor
  return (isDefault === standsFor ? models : byName).map((m) => ({
    id: m.value,
    label: m.displayName,
    note: m.description,
    efforts: m.supportedEffortLevels ?? [],
    ...(m === isDefault ? { isDefault: true } : {}),
  }))
}

/** Claude Code keeps each session at ~/.claude/projects/<folder>/<session id>.jsonl. */
function transcriptOf(sessionID: string): string | undefined {
  const projects = join(homedir(), '.claude/projects')
  if (!existsSync(projects)) return undefined
  // shortcut: scans every project folder; fine for hundreds, store the folder per session if that grows.
  for (const folder of readdirSync(projects)) {
    const path = join(projects, folder, `${sessionID}.jsonl`)
    if (existsSync(path)) return path
  }
  return undefined
}

/**
 * The transcript entry behind a message id. Ids are `<API message id>:<content block index>`
 * (./protocol.ts), and the transcript has one entry per content block, in order.
 */
async function entryOf(transcript: string, message: MessageID): Promise<string | undefined> {
  const [apiID, index] = message.split(':')
  if (!apiID || index === undefined || !/^\d+$/.test(index)) return undefined
  const uuids: string[] = []
  for (const line of (await readFile(transcript, 'utf8')).split('\n')) {
    if (!line.includes(apiID)) continue
    const entry = JSON.parse(line) as { type?: string; uuid?: string; message?: { id?: string } }
    if (entry.type === 'assistant' && entry.message?.id === apiID && entry.uuid && !uuids.includes(entry.uuid)) uuids.push(entry.uuid)
  }
  return uuids[Number(index)]
}
