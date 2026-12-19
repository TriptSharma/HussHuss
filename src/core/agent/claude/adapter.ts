import { randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CONTROL_SOCKET_ENV, MCP_SERVER } from '../../control-protocol'
import { SEARCH_PATH } from '../../tmux/tmux'
import {
  type AgentAdapter,
  type AgentSession,
  type Capabilities,
  type LaunchConfig,
  type MessageID,
  type SessionRef,
  AgentError,
} from '../interface'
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

export function locateClaude(): string | undefined {
  for (const dir of [...SEARCH_PATH, join(homedir(), '.local/bin'), join(homedir(), '.claude/local')]) {
    try {
      accessSync(join(dir, 'claude'), constants.X_OK)
      return join(dir, 'claude')
    } catch {
      // not here
    }
  }
  return undefined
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
    if (!claude) throw new Error('Claude Code is not installed')
    this.claude = claude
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

  private start(id: string, config: LaunchConfig, sessionArgs: string[]): Promise<AgentSession> {
    const args = [...BASE_ARGS, '--settings', ISOLATION, ...sessionArgs]
    const model = config.model ?? this.options.defaultModel
    if (model) args.push('--model', model)
    if (config.readOnly) args.push('--tools', READ_ONLY_TOOLS)
    // Claude Code's own sub-agents (Task, named Agent in newer versions) are hidden from the app and cost the same tokens: spawn_agent replaces them (T62).
    else args.push('--disallowedTools', 'Task', 'Agent')
    if (config.instructions) args.push('--append-system-prompt', config.instructions)
    const { mcp } = this.options
    if (mcp) {
      // The token is not here: the shim inherits AGENT_TOKEN, and command lines are visible to every user.
      const server = { command: process.execPath, args: [mcp.script], env: { ELECTRON_RUN_AS_NODE: '1', [CONTROL_SOCKET_ENV]: mcp.socket } }
      args.push('--mcp-config', JSON.stringify({ mcpServers: { [MCP_SERVER]: server } }), '--allowedTools', `mcp__${MCP_SERVER}`)
    }
    return startRunner(this.options, { kind: this.kind, id }, this.capabilities, config, [this.claude, ...args], {
      CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL: '1',
      MCP_TOOL_TIMEOUT: String(31 * 60 * 1000), // wait_for_agent may wait up to 30 minutes
    })
  }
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
