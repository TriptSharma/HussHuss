// The common agent interface (DESIGN.md §4). Everything outside an adapter sees only these types;
// no code outside an adapter checks which CLI it is talking to.

export type AgentKind = 'claude-code' | 'codex' | 'agy' | 'fake'

/** The CLI's own session: a Claude Code session id, a Codex thread id or an agy session id. Known from launch on. */
export interface SessionRef {
  kind: AgentKind
  id: string
}

/** An agent message, unique within a session. Adapters map it to whatever the CLI needs for forking. */
export type MessageID = string
export type RequestID = string
export type ToolCallID = string

export type ProviderIssue = 'quota' | 'overload'

export interface AgentAdapter {
  monitorProvider?(agentID: string, notify: (issue: ProviderIssue) => void): { progress(): void; close(failure?: string): void }
  /** Opt into agentd’s sandboxed run_command route. */
  readonly managedCommands?: boolean
  readonly kind: AgentKind
  /** Its CLI's name, as the app and spawn_agent show it (T63). */
  readonly label: string
  /** Models spawn_agent can pick, with a note on when each fits; undefined when the CLI can't list them, so any name goes to the CLI. */
  readonly models?: readonly AgentModel[]
  readonly capabilities: Capabilities
  /** The models your account can use now, asked from the CLI each time; none when it's signed out. */
  listModels(): Promise<ModelChoice[]>
  launch(config: LaunchConfig): Promise<AgentSession>
  /** Continues a stopped session with its history. The ref stays the same. */
  resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession>
  /**
   * A new session holding the history up to and including agent message `message`. Rejects with
   * `notSupported` without a fork capability, and `forkPointNotSupported` when the adapter can only
   * fork at turn ends and `message` doesn't end a turn.
   */
  fork(session: SessionRef, message: MessageID, config: LaunchConfig): Promise<AgentSession>
}

export interface AgentModel {
  id: string
  note: string
}

/** A model the picker offers. */
export interface ModelChoice {
  id: string
  label: string
  note?: string
  /** What the CLI runs when no model is picked. */
  isDefault?: boolean
  /** The effort levels it takes, lowest first; none when it has no such setting. */
  efforts: string[]
  /** The level it runs at when none is picked, when the CLI says. */
  defaultEffort?: string
}

export interface AgentSession {
  readonly ref: SessionRef
  /** Every event, in order, for one consumer. Ends after `ended`. */
  readonly events: AsyncIterable<AgentEvent>
  /** Allowed during a turn: the agent answers it in that turn or a later one. */
  send(message: OutgoingMessage): Promise<void>
  /**
   * Rejects with `unknownRequest` if the request is already answered (in the pane, say) or withdrawn,
   * and `answerDoesNotMatchRequest` if the answer is the wrong kind; the request then stays open.
   */
  respond(request: RequestID, answer: Answer): Promise<void>
  /**
   * Ends the running turn (`turnFinished` interrupted) and withdraws its open requests; the agent
   * keeps running. Does nothing when idle. Rejects with `notSupported` without `interrupt`.
   */
  interrupt(): Promise<void>
  /** Changes the model and effort (its default without one) from the next model call or turn. Rejects with `notSupported` when its process is from a build before this. */
  configure(model: string, effort?: string): Promise<void>
  /** Ends the session (`ended` stopped). Safe to call twice. */
  stop(): Promise<void>
}

export interface LaunchConfig {
  /** Tags the agent's tmux window, so agentd can find it after a restart. */
  agentID: string
  /** Shown as the tmux window name. */
  name: string
  workingDirectory: string
  readOnly: boolean
  /** Identifies this agent to ControlServer (passed as `AGENT_TOKEN`). */
  agentToken: string
  model?: string
  /** Reasoning effort, one of the model's `efforts`; the CLI's default without it. */
  effort?: string
  /** Added to the CLI's own system instructions: the main agent's role (DESIGN.md §6). */
  instructions?: string
  /** For `resume`: the conversation so far, which the runner shows in the pane before the CLI's own output. */
  history?: AgentEvent[]
}

/** What the agent can do. The UI disables actions the agent can't do. */
export type Capability =
  /** Claude Code. */
  | 'forkAtAnyMessage'
  /** Codex: only at an agent message that ends a turn. */
  | 'forkAtTurnEnd'
  | 'planApproval'
  /** The CLI asks its own questions. Without it, questions come only through the app's `ask_user` tool. */
  | 'builtInQuestions'
  | 'interrupt'
  /** It reads a message sent mid-turn at its next step, instead of when the turn ends (T59, T64). */
  | 'steer'

export type Capabilities = ReadonlySet<Capability>

export const canFork = (capabilities: Capabilities): boolean =>
  capabilities.has('forkAtAnyMessage') || capabilities.has('forkAtTurnEnd')

export type AgentErrorCode =
  | 'sessionEnded'
  | 'notSupported'
  | 'unknownSession'
  | 'unknownMessage'
  | 'forkPointNotSupported'
  | 'unknownRequest'
  | 'answerDoesNotMatchRequest'
  | 'launchFailed'
  /** A new chat's folder has no git commit to branch from (T29): the app offers to set up git. */
  | 'notGitRepo'

export class AgentError extends Error {
  constructor(
    readonly code: AgentErrorCode,
    readonly detail = '',
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'AgentError'
  }
}

// Events

export type AgentEvent =
  /** A message the agent received: sent from the app, or typed in its tmux pane. */
  | { type: 'userMessage'; message: OutgoingMessage }
  | { type: 'turnStarted' }
  | { type: 'messageStarted'; id: MessageID }
  | { type: 'textDelta'; id: MessageID; text: string }
  | { type: 'messageFinished'; id: MessageID }
  | { type: 'toolCallStarted'; call: ToolCall }
  | { type: 'toolCallFinished'; id: ToolCallID; result: ToolResult }
  | { type: 'request'; request: UserRequest }
  /** Answered here or in the pane, or withdrawn by the agent (e.g. on interrupt). */
  | { type: 'requestResolved'; id: RequestID }
  /** One model call ended (T61): its tokens, how long it took, and its model when the CLI says. */
  | { type: 'usage'; usage: TokenUsage; ms: number; model?: string }
  /** `usage` is the turn's tokens, when the CLI reports them (T47). */
  | { type: 'turnFinished'; outcome: TurnOutcome; usage?: TokenUsage }
  /** Always the last event. */
  | { type: 'ended'; end: SessionEnd }

export interface OutgoingMessage {
  text: string
  author: 'user' | 'parent' | 'system'
  /** What the CLI gets instead when this arrives mid-turn and the CLI can read it then (T59): `text` with a note on how to take it. */
  steer?: string
  /** What the CLI gets instead of `text`, which the chat shows: your message with the chat's history, after switching CLIs. */
  prompt?: string
  /** On a `userMessage`: it reached the CLI mid-turn, to be read at its next tool call. */
  midTurn?: boolean
}

export interface ToolCall {
  id: ToolCallID
  /** The CLI's tool name, e.g. "Bash", "Edit", "commandExecution". */
  name: string
  /** One line for the collapsed view: the command, the file name. */
  summary: string
  /** The full input, for the expanded view. */
  inputJSON: string
}

export interface ToolResult {
  isError: boolean
  output: string
  /** Set for file edits. */
  diff?: FileDiff
}

export interface FileDiff {
  /** Relative to the agent's working directory. */
  path: string
  unified: string
}

export type RequestKind =
  | { type: 'permission'; tool: string; summary: string; inputJSON: string; managedCommand?: boolean; /** Can't be allowed for the session. */ everyTime?: boolean }
  | { type: 'question'; questions: Question[] }
  /** Markdown plan text. */
  | { type: 'plan'; plan: string }

export interface UserRequest {
  id: RequestID
  kind: RequestKind
}

export interface Question {
  text: string
  /** Free text is always allowed, so no options means a free-text question. */
  options: { label: string; description?: string }[]
  multiSelect: boolean
}

export type Answer =
  /** `forSession`: and don't ask again for this tool in this chat, its sub-agents included. */
  | { type: 'allow'; forSession?: boolean; network?: boolean }
  | { type: 'deny'; reason?: string }
  /** One answer per question, in order. Several choices are joined with ", ". */
  | { type: 'answers'; answers: string[] }
  | { type: 'approvePlan' }
  | { type: 'requestChanges'; feedback: string }

export function accepts(kind: RequestKind, answer: Answer): boolean {
  switch (kind.type) {
    case 'permission':
      return answer.type === 'allow' || answer.type === 'deny'
    case 'plan':
      return answer.type === 'approvePlan' || answer.type === 'requestChanges'
    case 'question':
      return answer.type === 'answers' && answer.answers.length === kind.questions.length
  }
}

/** A turn's tokens. `input` counts every input token, cached or not; `cachedInput` is the part read from the cache. */
export interface TokenUsage {
  input: number
  cachedInput: number
  output: number
}

export type TurnOutcome = { type: 'completed' } | { type: 'interrupted' } | { type: 'failed'; message: string }

export type SessionEnd = { type: 'stopped' } | { type: 'crashed'; exitStatus?: number; message: string }

// Status

export type AgentStatus = 'idle' | 'running' | 'waitingInput' | 'waitingPermission' | 'done' | 'failed'

/** Derives an agent's status from its events in one place, so adapters only report what happened. */
export class AgentStatusTracker {
  status: AgentStatus = 'idle'
  /** Open requests; the value says whether it is a permission request. */
  private open = new Map<RequestID, boolean>()

  apply(event: AgentEvent): void {
    switch (event.type) {
      case 'turnStarted':
        this.status = 'running'
        break
      case 'request':
        this.open.set(event.request.id, event.request.kind.type === 'permission')
        this.status = this.waiting()
        break
      case 'requestResolved':
        this.open.delete(event.id)
        this.status = this.open.size === 0 ? 'running' : this.waiting()
        break
      case 'turnFinished':
        this.open.clear()
        this.status = 'idle'
        break
      case 'ended':
        this.status = event.end.type === 'stopped' ? 'done' : 'failed'
        break
    }
  }

  private waiting(): AgentStatus {
    return [...this.open.values()].includes(true) ? 'waitingPermission' : 'waitingInput'
  }
}
