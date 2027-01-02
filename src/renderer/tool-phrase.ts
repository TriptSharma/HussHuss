import type { ToolCall } from '../core/agent/interface'
import { MCP_SERVER } from '../core/control-protocol'

/** A tool call in plain words (T58): what was done, and the command, path or text it was done with. */
export interface Phrase {
  text: string
  detail?: string
}

type Input = Record<string, unknown>

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().split('\n')[0] : undefined)

// The CLIs' own tools, by name: Claude Code's, then Codex's item types.
const BUILT_IN: Record<string, (i: Input, summary: string) => Phrase> = {
  Bash: (i, s) => ({ text: 'Ran', detail: str(i.command) ?? s }),
  Read: (_, s) => ({ text: 'Read', detail: s }),
  Edit: (_, s) => ({ text: 'Edited', detail: s }),
  MultiEdit: (_, s) => ({ text: 'Edited', detail: s }),
  Write: (_, s) => ({ text: 'Wrote', detail: s }),
  NotebookEdit: (_, s) => ({ text: 'Edited notebook', detail: s }),
  Glob: (i, s) => ({ text: 'Looked for files', detail: str(i.pattern) ?? s }),
  Grep: (i, s) => ({ text: 'Searched the code for', detail: str(i.pattern) ?? s }),
  WebFetch: (i, s) => ({ text: 'Opened', detail: str(i.url) ?? s }),
  WebSearch: (i, s) => ({ text: 'Searched the web for', detail: str(i.query) ?? s }),
  TodoWrite: () => ({ text: 'Updated its to-do list' }),
  Task: (i) => ({ text: 'Asked a helper to', detail: str(i.description) }),
  Agent: (i) => ({ text: 'Asked a helper to', detail: str(i.description) }),
  ExitPlanMode: () => ({ text: 'Proposed a plan' }),
  AskUserQuestion: () => ({ text: 'Asked you' }),
  ToolSearch: (i, s) => ({ text: 'Looked up tools', detail: str(i.query) ?? s }),
  // Antigravity's (agy): run_command goes through the app's own tool.
  read_file: (_, s) => ({ text: 'Read', detail: s }),
  write_file: (_, s) => ({ text: 'Wrote', detail: s }),
  edit_file: (_, s) => ({ text: 'Edited', detail: s }),
  search_web: (i, s) => ({ text: 'Searched the web for', detail: str(i.query) ?? s }),
  ask_question: () => ({ text: 'Asked you' }),
  manage_task: () => ({ text: 'Updated its to-do list' }),
  update_steps: () => ({ text: 'Updated its to-do list' }),
  call_mcp_tool: (_, s) => ({ text: 'Used a tool', detail: s }),
  commandExecution: (_, s) => ({ text: 'Ran', detail: s }),
  fileChange: (_, s) => ({ text: 'Edited', detail: s }),
  webSearch: (_, s) => ({ text: 'Searched the web for', detail: s }),
}

/** `name` turns an agent id into its name. */
const APP_TOOLS: Record<string, (i: Input, name: (id: unknown) => string) => Phrase> = {
  spawn_agent: (i) => ({ text: `Started ${i.writes === false ? 'reader' : 'writer'} ${str(i.name) ?? 'a sub-agent'}`, detail: str(i.task) }), // writes defaults to true
  send_to_agent: (i, name) => ({ text: `Messaged ${name(i.agent_id)}`, detail: str(i.message) }),
  wait_for_agent: (i, name) => ({ text: `Waited for ${name(i.agent_id)}` }),
  get_agent_status: (i, name) => ({ text: `Checked on ${name(i.agent_id)}` }),
  stop_agent: (i, name) => ({ text: `Stopped ${name(i.agent_id)}` }),
  list_agents: () => ({ text: 'Listed its sub-agents' }),
  create_task: (i) => ({ text: 'Added a task', detail: str(i.title) }),
  update_task: (i) => ({ text: i.status === 'done' ? 'Finished a task' : 'Updated a task', detail: str(i.title) ?? str(i.notes) }),
  handoff_history: () => ({ text: 'Checked handoff history' }),
  claim_task: () => ({ text: 'Claimed a task' }),
  release_task: () => ({ text: 'Released a task' }),
  transfer_task: (i, name) => ({ text: `Transferred a task to ${name(i.agent_id)}` }),
  list_tasks: () => ({ text: 'Checked the task list' }),
  run_command: (i) => ({ text: 'Shell', detail: str(i.command) }),
  github: (i) => ({ text: 'GitHub', detail: i.action === 'push' ? 'push' : i.action === 'merge_pull_request' ? `merge pull request #${Number(i.number)}` : `open pull request ${str(i.title) ?? ''}`.trim() }),
  ask_user: (i) => ({ text: 'Asked you', detail: str(i.question) }),
}

/** A tool call in plain words. `names` gives an agent's name by id, for HussHuss's own tools. */
export function toolPhrase(call: ToolCall, names: (id: string) => string | undefined = () => undefined): Phrase {
  let input: Input = {}
  try {
    const parsed: unknown = JSON.parse(call.inputJSON)
    if (parsed && typeof parsed === 'object') input = parsed as Input
  } catch {
    // no input to read: the summary still says what it was
  }
  // HussHuss's tools: mcp__husshuss__x from Claude Code, husshuss.x from Codex.
  const app = call.name.match(new RegExp(`^(?:mcp__${MCP_SERVER}__|${MCP_SERVER}\\.)(\\w+)$`))?.[1]
  if (app && APP_TOOLS[app]) return APP_TOOLS[app](input, (id) => (typeof id === 'string' && names(id)) || 'a sub-agent')
  const builtIn = BUILT_IN[call.name]
  if (builtIn) return builtIn(input, call.summary)
  // Another MCP server's tool: mcp__server__tool, or server.tool.
  const mcp = call.name.match(/^mcp__(.+?)__(.+)$/) ?? call.name.match(/^([\w-]+)\.([\w-]+)$/)
  if (mcp) return { text: `Used ${mcp[2]!.replaceAll('_', ' ')} from ${mcp[1]}` }
  return { text: call.name, detail: call.summary || undefined }
}
