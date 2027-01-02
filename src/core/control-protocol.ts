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

export const RUN_COMMAND = {
  name: 'run_command',
  // Keep the first shell command available without loading every MCP schema in Claude.
  _meta: { 'anthropic/alwaysLoad': true },
  description: 'Run a finite foreground command in a workspace sandbox, offline unless the user enables network for this call. Git can commit, branch, merge and rebase in your own worktree; its config, hooks and other worktrees are read-only. Temporary files go in $TMPDIR, not /tmp: they last between your commands, the user sees them, and you can make git repositories there, but not in the project. Installed packages in the main project folder, such as node_modules, can be read: copy them (cp -Rc) if your worktree has none. No privilege escalation. Waits for exit and returns the exit status and last 8000 characters of output. No polling needed.',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      timeout_seconds: { type: 'integer', minimum: 1, maximum: 1800, description: 'Execution deadline after approval, within the 30-minute total call limit. Prefer this to sleep and kill.' },
      wait_reason: { type: 'string', description: 'Explain an intentional fixed delay or polling loop only when foreground completion cannot replace it.' },
    },
    required: ['command'],
    additionalProperties: false,
  },
} as const

/** For a main agent that can write: agentd runs it outside the sandbox, once the user allows that one call. */
const GITHUB = {
  name: 'github',
  description:
    "Push your branch to GitHub, open a pull request from it, or merge a pull request, with the user's login, which run_command doesn't have. The user approves every call on a card. " +
    'Use it only when the user asked for that step. Commit first: push sends your branch\'s last commit, never by force. Push before create_pull_request.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['push', 'create_pull_request', 'merge_pull_request'] },
      title: { type: 'string', description: 'create_pull_request: its title.' },
      body: { type: 'string', description: 'create_pull_request: its description, in Markdown.' },
      base: { type: 'string', description: "create_pull_request: the branch to merge into. Default: the repository's default branch." },
      number: { type: 'integer', minimum: 1, description: 'merge_pull_request: which one.' },
      method: { type: 'string', enum: ['merge', 'squash', 'rebase'], description: 'merge_pull_request: default merge.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
} as const

export const TOOLS = [
  {
    name: 'spawn_agent',
    description:
      'Start a sub-agent on a task, in its own terminal window, running at the same time as you. Returns its agent id at once. ' +
      'Its result comes back when it finishes: from wait_for_agent, or as a message to you if you are not waiting. ' +
      'A sub-agent costs tokens and time before it does any work: it starts with none of your conversation and re-reads what it needs, and a writer commits and hands in a report that you read and merge, ' +
      'about 90k input tokens and 15 s more for a small task (measured). Do small changes yourself. Start one when independent work can run in parallel, or a big read would fill your context.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Everything the sub-agent needs: it sees nothing of this conversation.' },
        name: { type: 'string', description: 'A short name for it, shown in the app.' },
        agent_type: { type: 'string', enum: ['claude-code', 'codex', 'agy'], description: 'Which CLI runs it: Claude Code, Codex or Antigravity (agy). Default: the same as you.' },
        model: { type: 'string', description: "Which model it runs. Default: its CLI's default." },
        task_id: { type: 'string', description: "A task from the task list for it to do: it becomes the task's assignee, and the task inProgress." },
        after: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Agent ids of writers you started whose work this task builds on, such as code that its docs or tests cover. It is held, and starts only once each is merged into your branch, ' +
            'from the commit that has their work; the merge result says when. If one is discarded or fails, it is cancelled and you are told. Leave it out for work that needs no one else\'s.',
        },
        writes: {
          type: 'boolean',
          description:
            'Whether it changes files. Default true: it gets its own git branch and worktree, started from your last commit. Your uncommitted changes are not in it, so commit first anything it needs. ' +
            'False: it runs read-only in your folder, for research or review.',
        },
        size: {
          type: 'string',
          enum: ['S', 'M', 'L'],
          description: 'How big the task is: S is 1–2 files and about 50 changed lines or fewer; M is 3–6 files, or a module to read first; L is many files or areas, long runs such as tests or builds, or a big read. If you can write, a writer of size S is refused unless reason is isolation or other-cli: do it yourself. Default: its task\'s size, if it has one.',
        },
        reason: {
          type: 'string',
          enum: ['parallel', 'context', 'isolation', 'other-cli'],
          description:
            'Why a sub-agent rather than you: parallel, it runs alongside other work; context, a big read kept out of your context; isolation, a risky change kept on its own branch; other-cli, another CLI or model, such as Codex reviewing Claude\'s work.',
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
  {
    name: 'send_to_agent',
    description:
      'Send a message to one of your sub-agents, or theirs: a follow-up, a correction, or more work. If it has ended, it is resumed first. ' +
      'If it is mid-turn, it reads the message when that turn ends. Its reply comes back to you like a result: from wait_for_agent, or as a message.',
    inputSchema: {
      type: 'object',
      properties: { agent_id: { type: 'string' }, message: { type: 'string', description: 'What to tell it: it sees nothing of your conversation.' } },
      required: ['agent_id', 'message'],
    },
  },
  {
    name: 'get_agent_status',
    description:
      "Check on one of your sub-agents, or theirs, without waiting: its status and what it means, its branch, its own sub-agents, its completion report, its last merge, and its last turn's result.",
    inputSchema: { type: 'object', properties: { agent_id: { type: 'string' } }, required: ['agent_id'] },
  },
  {
    name: 'stop_agent',
    description:
      'Stop one of your sub-agents, or theirs, and every agent under it. Use it for work that is no longer needed or has gone wrong. ' +
      'Their branches and folders are kept, so you can still merge or discard them, and send_to_agent resumes one.',
    inputSchema: { type: 'object', properties: { agent_id: { type: 'string' } }, required: ['agent_id'] },
  },
  {
    name: 'ask_user',
    description:
      'Ask the user a question and wait for the answer. Use it only for a decision you cannot make yourself; otherwise decide and say what you assumed. ' +
      'Give options when there are a few likely answers: the user can still write their own. If there is no answer within 30 minutes, or your turn ends, the question is withdrawn.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One question, with the context the user needs to answer it.' },
        options: { type: 'array', items: { type: 'string' }, description: 'Likely answers, each short.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'create_task',
    description:
      "Add a task to this session's task list, which you and your sub-agents share. Returns its task_id. A new task is todo.",
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'What the task is, in a line.' },
        notes: { type: 'string', description: 'Details, if any.' },
        assignee: { type: 'string', description: 'Who does it: "me", or the agent_id of one of your sub-agents.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'The task_ids that must be done before this one can start.' },
        size: { type: 'string', enum: ['S', 'M', 'L'], description: 'How big the task is: S is 1–2 files and about 50 changed lines or fewer; M is 3–6 files, or a module to read first; L is many files or areas, long runs such as tests or builds, or a big read. Do S yourself.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'handoff_history',
    description: 'Read your own pre-handoff history. Use pending for instructions since checkpoint or all for earlier messages, decisions, test results and changes. Continue with next as offset until null.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['pending', 'all'] },
        query: { type: 'string', description: 'Optional literal search in history.' },
        offset: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'update_task',
    description: "Change a task in this session's task list: its status as work goes on, its assignee, or what it waits for. Give only what changes. On significant progress, keep notes (requirements and decisions) and checkpoint (progress, blockers and next step) current in the same call.",
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        checkpoint: { type: 'string', description: 'Brief progress summary for your active task, up to 1200 characters. Leave it out when you mark the task done.' },
        status: { type: 'string', enum: ['todo', 'inProgress', 'done', 'failed'] },
        title: { type: 'string' },
        notes: { type: 'string' },
        assignee: { type: 'string', description: '"me", or the agent_id of one of your sub-agents. Empty to unassign. Moving an unassigned task to inProgress makes it yours.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Replaces the task_ids it waits for.' },
        size: { type: 'string', enum: ['S', 'M', 'L'] },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'claim_task',
    description: 'Atomically claim a ready unassigned task and start it. If already owned, choose another.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
  },
  {
    name: 'release_task',
    description: 'Return your active task to the unassigned queue. Stop working on it first.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
  },
  {
    name: 'transfer_task',
    description: 'Delegate your active task to a sub-agent after stopping work on it. Only changes task ownership. Use the app handoff for a fresh CLI in the same folder.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, agent_id: { type: 'string' } }, required: ['task_id', 'agent_id'] },
  },
  {
    name: 'list_tasks',
    description: "This session's task list: each task's status and assignee, and for a blocked task, which of the tasks it waits for aren't done yet.",
    inputSchema: { type: 'object', properties: {} },
  },
] as const

/** A CLI agentd can run, as spawn_agent offers it (T63). */
export interface CliChoice {
  kind: string
  label: string
  models?: readonly { id: string; note: string }[]
}

/** The tools with spawn_agent's CLIs and models filled in from what agentd has installed (T63). */
export function toolsFor(clis: CliChoice[], commands = false, github = false): object[] {
  const choices = clis.map((c) => `${c.kind} (${c.label})`).join(', ')
  const models = clis.map((c) => (c.models ? `${c.label}: ${c.models.map((m) => `${m.id}, ${m.note}`).join('; ')}.` : `${c.label}: any model name it accepts.`)).join(' ')
  const tools = [...TOOLS, ...(commands ? [RUN_COMMAND] : []), ...(github ? [GITHUB] : [])]
  return tools.map((tool) =>
    tool.name !== 'spawn_agent'
      ? tool
      : {
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            properties: {
              ...tool.inputSchema.properties,
              agent_type: { type: 'string', enum: clis.map((c) => c.kind), description: `Which CLI runs it: ${choices}. Default: the same as you.` },
              model: { type: 'string', description: `Which model it runs. Default: its CLI's default. Pick a cheaper model for small or simple work. ${models}` },
            },
          },
        },
  )
}

/** Whether a CLI's tool name is the app's `tool`: Claude Code names it `mcp__husshuss__<tool>`, Codex `husshuss.<tool>`. */
export const isAppTool = (name: string, tool: string): boolean => name === `mcp__${MCP_SERVER}__${tool}` || name === `${MCP_SERVER}.${tool}`
