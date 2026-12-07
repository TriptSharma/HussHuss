// The control protocol between the MCP shim inside an agent's CLI and agentd (DESIGN.md §7): one JSON
// object per line over control.sock, one call per connection. The shim sends its agent's token with
// every call; agentd knows the caller only by that token.

export interface ControlCall {
  token: string
  tool: string
  args: Record<string, unknown>
}

export interface ControlReply {
  text: string
  isError?: boolean
}

/** The MCP server name: tools appear to the CLI as `mcp__husshuss__<tool>`. */
export const MCP_SERVER = 'husshuss'

/** The env var that tells the shim where the control socket is. */
export const CONTROL_SOCKET_ENV = 'HUSSHUSS_CONTROL'

export const TOOLS = [
  {
    name: 'spawn_agent',
    description:
      'Start a sub-agent on a task, in its own terminal window, running at the same time as you. Returns its agent id at once. ' +
      'Its result comes back when it finishes: from wait_for_agent, or as a message to you if you are not waiting.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Everything the sub-agent needs: it sees nothing of this conversation.' },
        name: { type: 'string', description: 'A short name for it, shown in the app.' },
        agent_type: { type: 'string', enum: ['claude-code', 'codex'], description: 'Which CLI runs it: Claude Code or Codex. Default: the same as you.' },
        writes: {
          type: 'boolean',
          description:
            'Whether it changes files. Default true: it gets its own git branch and worktree, started from your last commit. Your uncommitted changes are not in it, so commit first anything it needs. ' +
            'False: it runs read-only in your folder, for research or review.',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'wait_for_agent',
    description: "Wait until one of your sub-agents finishes its task, and get its result. Returns early with a note if it's still running at the timeout.",
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string' },
        timeout_seconds: { type: 'number', description: 'How long to wait; default 600, at most 1800.' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'list_agents',
    description: 'List your sub-agents and theirs, with their status.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'submit_work',
    description:
      'For a sub-agent: hand in your completion report once your task is done and your changes are committed. Your branch cannot be merged without it. Make it your last step, then end your turn. ' +
      'Your parent gets it instead of your last message when your turn ends, so put everything it needs in it. Calling it again replaces the report.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'The task you were given, in your own words.' },
        approach: { type: 'string', description: 'How you did it: your approach and the main changes, with the files you touched.' },
        assumptions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Each decision you made without being told, one per item, so the reviewer can accept or reject each one. Empty if none.',
        },
      },
      required: ['goal', 'approach', 'assumptions'],
    },
  },
  {
    name: 'merge_agent',
    description:
      "Merge a finished writing sub-agent's branch into your own branch, with its completion report as the merge commit's message. Read its report and check its changes first. " +
      'It needs the report, no uncommitted changes to tracked files on either side, and the sub-agent not working. ' +
      'If the branches conflict and you can write, your folder is left mid-merge for you to resolve; if you are read-only, nothing changes and the sub-agent is sent back to resolve them. ' +
      'If the user reviews merges, it waits for their decision instead, which comes to you as a message: the merge done, or the changes they asked the sub-agent for.',
    inputSchema: {
      type: 'object',
      properties: { agent_id: { type: 'string' } },
      required: ['agent_id'],
    },
  },
] as const

/** Whether a CLI's tool name is the app's `tool`: Claude Code names it `mcp__husshuss__<tool>`, Codex `husshuss.<tool>`. */
export const isAppTool = (name: string, tool: string): boolean => name === `mcp__${MCP_SERVER}__${tool}` || name === `${MCP_SERVER}.${tool}`
