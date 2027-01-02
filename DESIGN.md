# Design doc: HussHuss

**Status:** draft v1, 2026-12-02. Written from the original spec, then updated with the results of the early spikes (Claude Code 2.1.331, Codex 0.173.0). Approved to proceed on 2026-12-02 (T07 in [TASKS.md](TASKS.md)), with the defaults in §9.

---

## 1. Summary

A Mac app (Electron, React and TypeScript) for running Claude Code and Codex agents, with every agent process inside tmux. You talk to one main agent. It reads and writes in the session's own branch, does small work itself, and splits bigger work into tasks for sub-agents when that pays for their cost (T62). Any agent can start a sub-agent on any installed CLI and model (T63). Every sub-agent that changes code works in its own git worktree. Before its work is merged, a worker hands in a completion report: goal, approach and assumptions. Questions and permission prompts appear as cards in the chat. Any conversation can be forked from any message.

## 2. Decisions already made

| Area | Decision |
|---|---|
| Platform | Electron 45 with React and TypeScript, macOS only. xterm.js for the terminal, SQLite for storage. Switched from Swift on 2026-12-03 (§2.1). |
| Project | One npm project. `src/core` is shared by every process; `src/main` is the window process, `src/renderer` the React UI, and `src/agentd`, `src/runner` and `src/mcp` the helpers. electron-vite builds them and electron-builder packages HussHuss.app (§3.5). |
| Agents | Claude Code and Codex from v1, both behind one common agent interface. |
| Process host | Each agent runs in its own window on a dedicated tmux server (`tmux -L <app-name>`, own config via `-f`). Agents keep running when the app quits. The in-app Terminal and each Copy Attach Command terminal get their own session grouped with `agents`, removed when they detach, so each follows its own agent (T45). |
| Background helper | `agentd` (the final name follows the app name) owns tmux, the store, the worktrees and the control socket. The app window is only a client, so agents keep full function while it's closed. |
| Main agent | Reads and writes in the session's worktree (T62). Does small work itself and sizes bigger work S, M or L; starts a sub-agent only to run work in parallel, keep a big read out of its context, isolate a risky change, or use another CLI or model. Keeps the task list. Chats started before T62 stay read-only coordinators. |
| Hierarchy | Any agent can start sub-agents, at any depth and as many at once as it wants (T64). A sub-agent may split a big task of its own the same way. You can message any sub-agent directly. |
| Worktrees | Every writing agent gets its own worktree and branch. A session branch collects merged work. Your checkout doesn't change until you merge the session branch. |
| Merging | The parent reviews the report and diff, then merges. An optional review setting makes merges wait for you. |
| Requests | Permission, multiple-choice, free-text and plan cards. Pinned above the composer, shown on the board's Needs you column, and sent as notifications. They come straight to you, never time out, and are never answered automatically. |
| Forks | Separate chats nested under the chat they came from: a forked main agent in the sidebar, a forked sub-agent in the session panel's agents. A forked worker gets a new worktree; a forked main agent gets a new session branch. |
| Layout | The board is home (T58): every agent in four columns, Needs you, Working, Ready to merge, and Your turn and done, with project filters and a filter box. Questions, permissions and plans are answered on their cards; a merge's card opens its review; any other click on a card opens its chat. A session's Team button opens its team drawer beside the columns and fades the other sessions: the members as a tree with how many messages each sent, then every message between you, the agents and HussHuss (tasks, results, messages, questions with your answers, app notes), filtered by who talked, and a box to write to any member. Each team card shows its latest message. The drawer's Flow tab draws the same messages as a sequence diagram, one column per agent; the daemon builds both from the stored events (the `team` UI call). Finished sub-agents stay off the board: their session's card counts them. A chat has a sidebar, laid out as option A: New chat, search (⌘F), then All agents (the board), Needs you and Review with their counts, then the conversations grouped under each project's name in capitals, with a + that starts another chat in that project, on its own session branch, without asking for the folder again (T68; the board's project filter has the same as New chat in _project_). Each main chat is named from the first line of your first message, with its CLI, how many agents it has and its status in words below, and a status dot. With a chat open, Chats, Files and Git switch what the sidebar lists (T70): the conversations, the folder the chat works in as a tree, or its session's commits as a graph. The chat's title bar gives its title, then its project, CLI and branch, and its status as a chip. A run of tool calls reads as one card of steps, and a step that started a sub-agent shows that agent's state now. The task list sits above the composer as one line of chips. The Agents button (⇧⌘A) opens the session panel beside the chat, which the app remembers: the session's requests waiting for you (answered there), its agents with their state, its tasks in full, its merges waiting for review, Merge session branch, and links to the team's messages and flow. With it open, the chips and the waiting line move into it. In the chat, tool calls read as plain steps ("Ran npm test", "Started writer mul"), HussHuss's notes as one-line events you can open, and the parent's messages to a sub-agent as "From lead". |
| Search and switcher | A search box at the top of the sidebar searches every chat's messages: yours, the agents', and their parents'. Its hits replace the chat list, newest first, each with its agent, CLI, session and the text around the match. Opening one scrolls its chat to the message and outlines it. ⌘K opens a quick switcher over every chat and agent: those waiting for you first, then those at work. It matches agent and session names. (T40) |
| Shortcuts and menus | Every shortcut is an item in the macOS app menu, where it's listed: New Chat ⌘N, New Codex Chat ⌥⌘N, Go to Chat ⌘K, Search Chats ⌘F, Stop ⌘., Fork from Last Reply ⌘D (the last reply that can be forked), Session Panel ⇧⌘A and Terminal ⌃`. A chat's title bar keeps Agents and Terminal as buttons; its other actions (merge the session branch, review setting, project settings, discard, copy the attach command) are in a ⋯ menu. One New chat button opens a menu of the CLIs when both are installed. (T41) |
| Look | Native-looking: system font, plain bordered buttons, gray pressed state, and color only for status (running, waiting, failed, diffs). It follows the system's light or dark mode. The embedded terminal takes the window's background, so it has no frame of its own. (T41) |

### 2.1 Why Electron (decided 2026-12-03)

The first scaffold (T08–T10) was Swift. We switched before any UI existed, when the port cost a few hours:

- **The chat transcript is the hardest part,** and web tools are strongest there: streaming markdown, code highlighting, diffs, and selecting text across messages, which SwiftUI can't do.
- **One language for everything:** UI, agentd, runner and MCP shim. There are official TypeScript libraries for MCP and the Claude Agent SDK (still to be checked against our needs in T11).
- **Testing:** Playwright can drive the whole app, and iteration uses hot reload.
- **The cost:** about 260 MB on disk and more memory than a native app, and Mac look-and-feel has to be imitated.

## 3. Architecture

### 3.1 Processes

```
┌─────────── UI app (Electron + React) ────────────┐
│ board · sidebar · chat · session panel · cards   │
│ Notifier (macOS notifications)                   │
└────────────────────────┬─────────────────────────┘
                         │ local socket (UI protocol)
┌────────────────────────▼─────────────────────────┐
│ agentd: background helper inside the app bundle  │
│   Orchestrator · Store (SQLite) · WorktreeManager │
│   TmuxController · ControlServer                  │
└──────┬──────────────────────────────┬────────────┘
       │ tmux -L <app-name> -C        │ Unix socket: agent events and MCP calls
┌──────▼──────────────────────────────▼────────────┐
│ tmux server, one window per agent:               │
│   agent-runner ──stdio── claude / codex          │
│                           └─ MCP shim (stdio)    │
└──────────────────────────────────────────────────┘
```

**Why a background helper (decided 2026-12-02):** agents keep running after the app quits, and they still need the control layer while it's closed. Without a helper, a sub-agent's `spawn_agent`, `submit_work` or permission prompt would fail whenever the UI is closed. `agentd` is registered as a LaunchAgent through `SMAppService`, which Electron exposes as `app.setLoginItemSettings({ type: 'agentService' })`. It owns the store, the tmux server, the worktrees and the control socket. The UI app is only a client, so quitting it changes nothing for the agents, and reopening it just reconnects.

**Why `agent-runner` (confirmed by spike T04):** sending JSON through a tmux pane's terminal (pty) is fragile. Typed input gets echoed back, and macOS cuts terminal input lines at 1024 bytes (`MAX_CANON`). So each tmux window runs a small runner instead, `agent-runner --agent <id> -- claude -p --output-format stream-json ...`. The runner holds the CLI's stdin and stdout as pipes and forwards structured events to `agentd`. It also prints a readable transcript into the pane, so `tmux attach` shows a normal conversation instead of raw JSON, and lines typed into the pane are sent on as messages. If `agentd` restarts, the runner buffers events and reconnects. For Codex, the runner starts `codex app-server` and speaks its JSON-RPC protocol over the same pipes.

### 3.2 Components

| Component | Process | Job |
|---|---|---|
| `TmuxController` | agentd | Runs the dedicated tmux server, creates and kills windows, reads control-mode (`-C`) notifications, and finds running agents after a restart. Built in T09 as `Tmux`, `TmuxServer` and `TmuxControlClient` (see §3.4). |
| `AgentAdapter` (Claude Code, Codex, agy) | agentd | Implements the common interface (§4) by building the runner command line and translating each CLI's events. The only place that knows about a specific CLI. |
| `agent-runner` | tmux window | Connects the CLI's stdio to agentd and shows the readable transcript in the pane. |
| MCP shim | started by the CLI | A small stdio MCP server that forwards tool calls to `ControlServer`, carrying the agent's token. |
| `ControlServer` | agentd | Handles MCP tool calls, checks the token and the caller's allowed scope, and calls the Orchestrator. |
| `Orchestrator` | agentd | The agent tree, tasks, limits, routing of requests, the merge policy and result delivery. |
| `WorktreeManager` | agentd | Session branches, a worktree per writer (branched from the parent's last commit), setup scripts, merges and cleanup. |
| `Store` | agentd | SQLite, the single source of truth (§5). Node's built-in `node:sqlite` is preferred, so the app ships no native modules. |
| `Notifier` | UI app (window process) | macOS notifications with answer buttons (T39), from the agent list agentd sends. agentd runs as plain Node, which can't post them, so they show while the app is running, its window open or not. |
| UI | app | Views only. Holds no agent state of its own. |

### 3.3 What the tmux pane shows

The program running in each tmux pane is `agent-runner`, not the CLI. The runner starts the CLI as a child process connected by plain pipes, so the CLI's JSON never goes through the terminal. Only the runner's readable text is shown in the pane.

- **Output:** each JSON line from the CLI goes through that CLI's adapter parser and becomes common `AgentEvent`s. The runner sends the events to `agentd` (which feeds the app's chat) and also prints them in the pane as text. Because the pane renders the common events, it looks the same for Claude Code and Codex.
- **Input:** messages from the app arrive through the `agentd` socket, and lines typed in the pane come from the keyboard. The runner is the only thing that writes to the CLI's stdin, so the two sources never get mixed up. Anything typed in the pane also shows up in the app's chat.
- **How it looks:** text streams in as it arrives. Each tool call is one line with its result. A file edit shows the file name and the number of lines added and removed. Questions and permission requests appear as a prompt that can be answered in the pane or in the app. Whichever answer comes first is used, and the other side updates.
- **Keyboard:** the runner switches the terminal to raw mode, turns on bracketed paste and handles line editing itself, so long or pasted input isn't cut at the terminal's 1024-byte limit. A paste, newlines included, becomes part of one message and shows as `[pasted N chars, L lines]`; Backspace removes it whole. Enter sends, Ctrl-U clears the line, and Ctrl-C interrupts the current turn without killing the agent (with no turn running it clears the line). Tested in the pane input spike.
- **History:** the pane's scrollback holds the session. When a runner starts for a resumed session, it first prints the stored history it gets from `agentd`.

Example of an attached pane:

```
─ claude · auth-fix · <app-name>/auth-fix-3f2a ──────────────
› main: Fix the token refresh bug in AuthClient
● The refresh only runs after a request has already failed,
  so concurrent requests race. I'll serialize it.
  ⎿ Read   Sources/Auth/AuthClient.swift
  ⎿ Edit   Sources/Auth/AuthClient.swift  +14 −6
  ⎿ Bash   swift test  ✓ 48 passed
? Permission: git push origin <app-name>/auth-fix-3f2a
  [y] allow once  [a] always  [n] deny   (or answer in the app)
› you: n, don't push, just commit
```

### 3.4 tmux layer (T09)

- **One session, `agents`,** with a placeholder `home` window, so the session survives when the last agent window closes. One window per agent.
- **Windows are tracked by tmux window id** (`@3`, stored as `agent.tmux_window`). Each window also carries its agent's id in the `@agent` window option, so agentd can match windows to agents after a restart.
- **Commands run with `exec`** and every argument single-quoted. The pane's process is then the runner itself, and with `remain-on-exit` a dead pane keeps its exit status.
- **Clean environment:** every tmux call runs with HOME, USER, LOGNAME, the discovered PATH, LANG, SHELL and TERM only, plus TERMINFO_DIRS when the bundled tmux is in use. Per-agent variables such as `AGENT_TOKEN` go in with `new-window -e`. A packaged app uses its bundled tmux (`Contents/Resources/bin/tmux`), passed to agentd as `--bundled-tmux`.
- **Finding tools (I1):** `src/core/tools` checks saved overrides, bundled tmux, the login shell's PATH, known install folders, then system paths. The UI's `tools`, `rescanTools` and `setToolOverride` requests show and change the results.
- **Setup checks (I2):** agentd's `doctor` request (`src/agentd/doctor.ts`, logic in `src/core/doctor.ts`) turns the last tool scan, or a new one with `rescan`, into a checklist: tmux, git, each CLI, and each installed CLI's sign-in (`claude auth status --json`, `codex login status`, run with the agents' PATH and a 10s limit). Each line has an id, `ok`/`missing`/`warning`, a message, whether it's required (tmux, git, and a CLI only while the other isn't usable), and its fixes: install commands (chosen by agentd per platform), Sign in, Choose path…. It runs only when asked, never at startup. Codex's sign-in is checked, and done, with HussHuss's own `CODEX_HOME` (T46), where its agents run. `scripts/doctor.sh` (shipped as `Contents/Resources/doctor.sh`, I7) prints the same checklist in a terminal: it asks the running agentd, else runs the same code itself, and adds a tmux self-test and the app's location, signature and quarantine flag. `runFix` runs a fix's command in a tmux window tagged `@agent=setup-<check>-<action>`, which `openTerminal` streams like an agent's. Only commands from agentd's own checklist can run. The window adds an app-location check (`app.isInApplicationsFolder()`). If the app runs translocated, it offers `moveToApplicationsFolder()` before it starts agentd. The setup screen shows on first launch, until Start is clicked once, and later whenever no CLI is usable. The agentd stamp includes the script's path, so an app that was moved replaces the agentd started from its old place.
- **Control mode** attaches with `-f no-output,ignore-size`, so only lifecycle notifications arrive: window added, closed and renamed, and server exit. tmux has no pane-died notification, so the client subscribes to `#{pane_dead} #{pane_dead_status}` with `refresh-client -B`, which reports each death with its exit status.
- **Input** goes through a uniquely named paste buffer with `paste-buffer -p` (bracketed when the program asks for it), then `send-keys Enter`.
- **Config file:** the packaged app ships `tmux.conf` in `Contents/Resources`; in development it's `config/tmux.conf`.

### 3.5 Packaging and runtime

- **No Node needed on users' Macs.** The helpers run on the Node inside Electron (24.23 in Electron 45): `ELECTRON_RUN_AS_NODE=1 HussHuss.app/Contents/MacOS/HussHuss <script>`. Checked with an empty environment and no Homebrew on the PATH. Electron's `RunAsNode` fuse must stay on.
- **The app ships no `node_modules`.** electron-vite bundles everything into `out/`, and all packages are dev dependencies. `app.asar` holds `out/` and `package.json` only. The helper scripts (`out/main/**`) are unpacked to `app.asar.unpacked`, because tmux panes and launchd start them as plain files. The packaged app also ships tmux (I3), built by `scripts/build-tmux.sh` from the sources pinned in `scripts/tmux-sources.sh`, with libevent, ncurses, utf8proc and jemalloc linked statically, so it needs only macOS's own libraries. It's ad-hoc signed. `Resources/terminfo` has `tmux-256color`, `tmux` and `screen-256color`, compiled in the classic format that macOS's own ncurses also reads. `Resources/terminfo-extended` has `xterm-256color` in ncurses 6's format, too big for the classic one. With the bundled tmux, `cleanEnvironment()` sets `TERMINFO_DIRS=<terminfo>::<terminfo-extended>`: the classic folder first, then the system's (the empty entry), then the extended one as a fallback. `src/core/tools/bundled.ts` finds bundled tools as `<resources>/bin/<name>`, using the platform's executable name. The licenses are in `Resources/licenses/`. Development uses Homebrew's tmux, which setup checks.
- **Tests run on the shipping runtime:** `npm test` runs Vitest on Electron's Node 24, not the system Node.
- **Pinned development tools:** Node 24, or 26 and later (`devEngines`; 25 is rejected), and npm 11. `.nvmrc` says 24, Electron's Node. Exact versions are saved, the lockfile is committed, and `engine-strict` is on. npm's install-script guard stays on; electron-winstaller's script is blocked, since it's Windows only. `scripts/setup.sh` checks all of this.
- **Updates (I5):** Squirrel.Mac needs a Developer ID, so the window updates itself (`src/main/updater.ts`, `src/core/update/`). It checks GitHub Releases for a newer version: 15 s after start, every 12 hours, and from the app menu. The repository comes from `HUSSHUSS_REPO` at build time. Installing an update:
  1. downloads it with Node's `fetch`, which adds no quarantine flag;
  2. verifies it against `SHA256SUMS`, and against an ed25519 `SHA256SUMS.sig` once a public key is built in;
  3. unpacks it beside the app and checks its signature and version;
  4. quits, and a detached helper swaps the bundles and opens the new app.

  The notice sits at the foot of the sidebar and in the board's bar. The old copy stays in `.husshuss-update/` until no helper from it runs; the new window checks a minute after it starts and every 10 minutes, and deletes it with `rm -rf`, because Electron's `fs` takes `app.asar` for a folder. `RUNNER_PROTOCOL` (in agentd's and the runners' hellos) decides what happens to agentd. The window replaces an agentd from another build at once if it speaks the same protocol. Otherwise it keeps that agentd until its agents stop, and an agentd whose app was replaced starts no new runners. `scripts/test-update.sh` tests a real update with a renamed throwaway build (`HUSSHUSS_APP_NAME`).
- **Signing:** ad-hoc with the hardened runtime for now. A Developer ID and notarization come with distribution.

## 4. Common agent interface

The rest of the system only sees this. No code outside an adapter checks which agent type it's dealing with.

The interface is in `src/core/agent/interface.ts` (built in T10 in Swift, ported to TypeScript). In short:

```ts
interface AgentAdapter {
  readonly kind: AgentKind                        // 'claude-code' | 'codex' | 'fake'
  readonly capabilities: ReadonlySet<Capability>
  launch(config: LaunchConfig): Promise<AgentSession>
  resume(session: SessionRef, config: LaunchConfig): Promise<AgentSession>          // same ref
  fork(session: SessionRef, message: MessageID, config: LaunchConfig): Promise<AgentSession>
}

interface AgentSession {
  readonly ref: SessionRef                        // known at launch
  readonly events: AsyncIterable<AgentEvent>      // one consumer; ends after 'ended'
  send(message: OutgoingMessage): Promise<void>   // from me, the parent or the system; allowed mid-turn
  respond(request: RequestID, answer: Answer): Promise<void>  // 'unknownRequest' if already answered or withdrawn
  interrupt(): Promise<void>                      // ends the turn, withdraws its requests, keeps the process
  stop(): Promise<void>                           // safe to call twice
}

interface LaunchConfig { agentID; name; workingDirectory; readOnly; agentToken; model?; effort? }

type Capability = 'forkAtAnyMessage' | 'forkAtTurnEnd' | 'planApproval' | 'builtInQuestions' | 'interrupt'

type AgentEvent =                                 // discriminated on `type`
  | userMessage        // every message the agent received, from the app or typed in its pane
  | turnStarted
  | messageStarted | textDelta | messageFinished
  | toolCallStarted | toolCallFinished            // file edits carry a FileDiff
  | request            // permission / question (Question[]) / plan (markdown)
  | requestResolved    // answered here or in the pane, or withdrawn
  | turnFinished       // completed, interrupted, failed(message); usage: input, cached input and output tokens (T47)
  | ended              // stopped or crashed(exitStatus, message); always last

type Answer = allow(forSession?) | deny(reason?) | answers(string[]) | approvePlan | requestChanges(feedback)
```

Changes from the v1 sketch, settled while building T10:

- **The session ref is known at launch,** so there's no `sessionStarted` event. Claude Code takes the id from `--session-id <uuid>`, and Codex returns it from `thread/start`.
- **Status is derived, not reported.** `AgentStatusTracker` works out idle, running, waiting (input or permission), done or failed from the events, in one place, so adapters only report what happened.
- **New events:** `userMessage` (pane-typed messages reach the chat), `turnStarted`, `requestResolved` (a card answered in the pane updates in the app), and `ended`.
- **Dropped until needed:** the `images` capability (until the composer takes attachments), `LaunchConfig.firstMessage` (call `send` after `launch`), and a separate `error` event (failures arrive as `turnFinished` failed or `ended` crashed).
- **`fork` takes an agent message id.** To fork from one of my messages (T31), fork at the agent message before it and send the edited text.

**Contract tests** (`src/core/agent/contract.test.ts`): 11 checks covering streaming order, a tool call that writes a file, permission allow and deny (including a wrong-kind answer and a double answer), a question, a plan revised then approved, interrupt (mid-stream and with an open request), messages sent mid-turn, stop, resume and fork. A capability that's off is checked to reject with `notSupported`. Each adapter supplies a `ContractSubject`: the prompts that make its agent do each behaviour. The fake adapter (`FakeAgentAdapter`, also for UI work) runs the suite as three subjects: like Claude Code, like Codex, and with no fork or interrupt.

### 4.1 Adapter mapping (tested in spikes T04–T06 and G1)

| Interface | Claude Code 2.1.331 | Codex 0.173.0 | agy 1.6.3 (G1–G3) |
|---|---|---|---|
| Process | `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` | `codex app-server` (JSON-RPC over stdio, newline-delimited) | `agy acp --disable-telemetry --gemini-dir <app agy folder> --log-file <folder>/logs/<agent>.log --agent husshuss-{writer,writer-shell,reader}` (ACP: JSON-RPC over stdio, newline-delimited); signed in with a Gemini API key (`authenticate` `gemini-api-key`), never a personal Google login |
| `sessionStarted` | `system` / `init` event with `session_id` | `thread/start` returns `thread.id` | `session/new` returns `sessionId` |
| `send` | a `{"type":"user",…}` line on stdin | `turn/start` | `session/prompt`; held while a turn runs (no steer yet) |
| `textDelta` | `stream_event` text deltas | `item/agentMessage/delta` | `session/update` `agent_message_chunk`, with `messageId` `step-N` |
| Tool calls | `assistant` tool_use and `user` tool_result | `item/started` / `item/completed` (commandExecution, fileChange, mcpToolCall) | `tool_call` / `tool_call_update` per `toolCallId` (`completed` or `failed`); the app's tools as `call_mcp_tool` |
| Permission card | `can_use_tool` control request; answer allow, or deny with a reason | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`; answer accept or decline | `session/request_permission`; answer the `allow_once`/`allow_always` or `reject_once` option. Edits ask through an `ask: write_file(*)` rule (`agentMode` unset is auto, which doesn't ask) |
| Question card | AskUserQuestion through `can_use_tool`; answer with `answers` | Built-in tool is off by default, so use the app's `ask_user` MCP tool | Off: `ask_question` isn't in the agents' tools, so questions use the app's `ask_user` |
| Plan card | ExitPlanMode through `can_use_tool` with the plan text; deny with a message means "request changes" | Not supported, so `planApproval` is off | Not supported, so `planApproval` is off |
| `interrupt` | `interrupt` control request, sent once the turn's first event arrives: one sent earlier is answered and dropped (T48) | `turn/interrupt` with the turn's id, sent once `turn/started` arrives: Codex refuses it earlier, even after `turn/start`'s reply names the turn (T48) | `session/cancel` (a notification), sent at once (`interruptsAnyTime`); open requests answered `cancelled` |
| `turnFinished` | `result` event | `turn/completed` (status completed or interrupted) | `session/prompt`'s reply: `stopReason` `end_turn` or `cancelled`. A model error (402, 429) comes as agent text "⚠ agent executor error: …" with `end_turn`, and is reported `failed`. On 503 agy retries silently, and the turn hangs |
| Read-only | `--tools Read,Grep,Glob,AskUserQuestion`, plus the app's MCP tools | `sandbox: read-only`, `approvalPolicy: never` | The `husshuss-reader` custom agent: read_file, search_web, manage_task, update_steps, plus the app's MCP tools |
| Own sub-agents | Off: a writable agent runs with `--disallowedTools Task Agent`, so its sub-agents go through `spawn_agent`, where the app sees them and their cost (T62) | Off: `agents.enabled = false` | Off: custom agents in `<folder>/agents/` list their `tools:` without invoke_subagent, swarm, run_workflow and the rest (permission rules can't name them) |
| Model | `--model opus\|sonnet\|haiku`, the aliases that follow each family's latest model | `model` in the thread's config, any name | `session/set_model` with `<family>-<level>` ids, e.g. `gemini-4-hydrogen-low` |
| The picker's models (T69) | `initialize`'s `models`; signed out when its `account.tokenSource` is `none` | `model/list`, after `login status` says it's signed in | A short-lived `agy acp` `session/new`'s `availableModels`, grouped into families with their levels as efforts; none without a key |
| Changing model and effort (T69) | `set_model` and `apply_flag_settings` control requests, from the next model call; `--model` and `--effort` at a start | `model` and `effort` on each `turn/start`; `model` and `model_reasoning_effort` at a start | `session/set_model` `<family>-<effort>`, or `session/set_config_option` `model` for a family alone |
| Tokens per model call (T61) | `message_start` and `message_delta` usage, timed from when the call's input was sent | `thread/tokenUsage/updated`, the change since the last one (untested, T46) | `usage_update` `_meta.antigravity.turnUsage`, the turn's running total, so each call is the change; input = inputTokens + cachedReadTokens |
| App MCP tools | `--mcp-config <json> --strict-mcp-config` | `mcp_servers` in the thread's `config` (JSON; `-c` splits keys at every dot), with `env_vars = ["AGENT_TOKEN"]` so the token stays off command lines; auto-accept the `mcpServer/elicitation/request` approvals for the app's own server | stdio entry in `session/new`'s `mcpServers`; the shim inherits `AGENT_TOKEN`; allowed by an `allow: mcp(husshuss/*)` rule |
| `resume` | `--resume <id>` | `thread/resume` | `session/resume` (-32002 or "Failed to read session" → unknownSession) |
| `fork` | `--resume <id> --resume-session-at <message-uuid> --fork-session` (hidden flag); fallback: a cut-down transcript copy | `thread/fork` with `lastTurnId` | `session/fork` with `_meta.jetbrains.air.fork.messageId`: branches after the turn holding that message, so `forkAtTurnEnd` |

### 4.2 Launch rules (from the spikes)

- **Clean environment.** Start every agent with HOME, USER, the PATH tool discovery builds, LANG and TERM, plus `AGENT_TOKEN`. Never pass on the helper's or app's other variables.
- **No stray MCP servers.** Use `--strict-mcp-config` for Claude Code. Codex agents run with the app's own `CODEX_HOME` (§9 Q7), start with `--disable apps --disable plugins`, and have configured MCP servers turned off. This keeps the app's agents isolated from the user's CLI setup.
- **agy's own folder.** agy agents run with `--gemini-dir` set to the app's agy folder and `--log-file` inside it, so your `~/.gemini` config, conversations and MCP servers aren't read or written (G1). Their login is a Gemini API key stored there (`gemini-api-key`, mode 0600) and given to agy only in its environment: the runner reads it, because tmux passes a window's environment on its command line. The adapter rewrites `antigravity-cli/settings.json` and the custom agents in `agents/` on each launch.
- **Quote everything.** Every path passed to tmux is shell-quoted, because the app's folders live under "Application Support".
- **Raw keyboard.** The runner reads pane input in raw mode with bracketed paste (`ESC[?2004h`), because terminal line mode drops anything past 1024 bytes. Keep OPOST on so output newlines still work, decode UTF-8 incrementally, buffer escape sequences split across reads, and restore the terminal on exit and on SIGTERM/SIGHUP. The runner reports `runner_started` when it's ready for input.
- **MCP shim.** Answer unknown methods such as `server/discover` with "method not found", so clients fall back to `initialize`.

### 4.3 Foreground shell commands

Writable agents with HussHuss MCP use `run_command`. Claude Code excludes Bash and PowerShell. Codex disables shell_tool and unified_exec. Read-only agents keep their previous restricted tools and agentd rejects direct command calls from them. Restart an existing CLI session to apply the launch flags.

Claude, Codex and Antigravity share one macOS sandbox for app-run commands. The daemon starts `/usr/bin/sandbox-exec` with a deny-by-default policy before executing any command. A missing or rejected sandbox ends the call. The sandbox also applies to child processes. This boundary covers `run_command` only. Native CLI tools, project setup and app-managed Git operations have their own policies.

Only exact inspection forms can run without a prompt. These include `pwd`, basic `ls` variants, `cat package.json`, and selected `git status` and `git diff` forms when Apple Git is available. They use fixed executable paths and arguments, with no shell, subprocesses or workspace writes. Git disables optional locks, hooks, external diffs, text conversion and submodule traversal. Piped, redirected, chained or unfamiliar commands and project scripts prompt by default. “Allow run_command this session” grants offline sandboxed execution for the current chat and its writable sub-agents, including pending commands. Like other tool grants, it survives resuming that session. Use More → Revoke Session Shell Approval to ask again, including when you need to allow network access once. The general tool wildcard cannot grant shell access. Direct elevation requests are refused.

Approved commands can change or delete working files, and commit, branch, merge and rebase: they can write the repository's objects, refs and logs, and their own worktree's state. Git config, hooks and other worktrees stay read-only, since changing those would run code outside the sandbox the next time agentd or you run git there. The daemon passes in your git name and email, which the sandbox can't read from `~/.gitconfig`, and refreshes the index before a git command, so that git doesn't need to open a hidden tracked file such as `.npmrc`. A project that is a subfolder of a repository, or a linked worktree, doesn't get git in the sandbox. A command can stop only the processes it started itself.

What a command can read besides the workspace and the project's Git metadata (T73): the packages installed in your own project folder (`node_modules`, `.venv`, `venv`, `vendor`, `Pods`), system tools, Homebrew, Xcode and its command line tools, Python and Java from `/Library`, and the tools of common version managers in your home (nvm, Volta, fnm, asdf, mise, pyenv, uv, rbenv, rustup, SDKMAN), `~/.local/bin`, the `bin` folders of Cargo, Go, Bun and Deno, and the Android SDK. All of it is read-only. Your own PATH decides which version runs. The sandbox blocks common credential paths such as `.env`, SSH keys and cloud configuration. This is path-based protection. Secrets embedded in source, repository history or other readable files can still appear in command output. macOS also lets any program you run read the arguments and environment of your other programs, and no sandbox rule stops that, so a key in another program's environment can be read, though not sent anywhere while the command is offline. An unchecked-by-default option enables outbound TCP and DNS for that command and its children only. This permits sending readable data off the machine. No session approval or MCP argument grants this exception.

Each agent has a temp folder, which is also its commands' home (T73). It lasts between commands, until its branch is gone or the Mac restarts, and Files shows it under the project. Commands may write anything there, git repositories and made-up `.env` files included, start servers on Unix sockets there, and run tmux, so a project's own tests can. The temp folders are on a disk image of their own, attached at `/private/tmp/HussHuss-<uid>` by the first command. That is what makes git repositories safe there: macOS can't move a folder to another disk, only copy it, and the sandbox refuses the copy at `.git`. A repository moved into the project could otherwise run its config outside the sandbox the next time git looks at the project. If the disk can't be attached, a command gets an ordinary temp folder, without git repositories. Sockets anywhere else stay closed: your tmux's or agentd's would lead out of the sandbox. Servers on a TCP port don't work, and macOS doesn't start a sandbox inside another, so HussHuss's tests of the sandbox itself are skipped when an agent runs them; CI runs them. Once an agent's last running command ends, whatever its commands left running, found by its home, is stopped.

The 30-minute deadline includes approval time. The daemon starts a foreground process group with a clean environment and no interactive input. Interrupting the turn or losing the control connection cancels the command. The UI shows an elapsed timer and receives a rolling preview separately from the event history. The CLI receives one final result with the exit status and up to 8,000 characters of combined output. Only that result enters the agent's tool history.

Agents should batch related tests and rerun only failing checks. Set `timeout_seconds` (1–1800) for a shorter process deadline after approval. The overall 30-minute deadline still applies. Before approval, HussHuss checks for common polling loops and sleeps of five seconds or longer. An intentional wait requires a `wait_reason` visible on the approval card. These checks are heuristics for shell text, not a parser for scripts launched by a command.

Within one agent turn, three failures of the same trimmed command block further retries. A success resets that command's failure count. A terminal quota diagnostic on stderr can stop the process group immediately. An unsuccessful exit with a terminal quota diagnostic in the output tail also blocks repeats for the rest of the turn. A generic 429 or 503 alone does not indicate exhausted quota. Read-only checks and approval still apply.

### 4.4 Chat performance

The Performance panel uses entry timestamps and CLI usage events. Active time is the sum of turns, excluding idle gaps. Outstanding input requests take precedence over tools, and concurrent tools occupy one interval. The chart caps reported model time at the remaining active time because some CLIs include tool waits. Unattributed time includes calls whose usage hasn't arrived. The delay count flags command text, including historical native shell calls, without claiming the delays actually ran. Updates stay in the renderer.

### 4.5 GitHub

Commands never get a GitHub login: the sandbox closes Keychain, `~/.config` and `~/.ssh`, and allowing network doesn't change that. Instead, a main agent that can write has the `github` tool (T92), and agentd does the work itself, outside the sandbox (`src/agentd/github.ts`). It can push the branch checked out in the agent's folder, open a pull request from it, and merge a pull request in the project's repository. Pushing uses your git login. Pull requests use the GitHub CLI (`gh`), which you install and sign in to. The repository is the project's `origin`, which must be on github.com.

Every call waits for you on a card of its own. No session grant covers it, including “Allow all this session”. An approval covers only what the card shows:
- **Push** sends the commit on the card, even if the agent moves the branch meanwhile, and never by force.
- **Open a pull request** is refused until GitHub has the branch's last commit.
- **Merge** names the head commit, so GitHub refuses it if the branch has moved. A card says so when GitHub doesn't call the pull request ready, for example because a check failed.

Git runs in your project folder, whose config the sandbox can't change, and without hooks. `core.hooksPath` may point into the project, such as `.husky`, and an agent could change those scripts to run outside the sandbox with your login. So your `pre-push` checks don't run, and Git LFS files aren't uploaded.

## 5. Data model (SQLite)

| Table | Key columns |
|---|---|
| `project` | id, path, name, is_git, setup_script, review_required, proof_required |
| `session` | id, project_id, main_agent_id, base_branch, session_branch, worktree_path |
| `agent` | id, session_id, parent_id, kind, name, status, writes, depth, branch, worktree_path, tmux_window, cli_session_ref, token_hash, review_required (covers the agents under it too), model (T63), effort (T69) |
| `conversation` | id, agent_id, forked_from_conversation_id, forked_at_message_id |
| `message` | conversation_id, seq, author (me, agent, parent, system), content_json (one agent event and the answer it carried, as the UI protocol's `Entry`), status (the agent's status after it), created_at |
| `request` | id, agent_id, kind, payload_json, status (open, answered), answer_json, created_at, answered_at |
| `task` | id, session_id, title, assignee_agent_id, status (to do, in progress, in review, merged, failed), branch, size and reason (T62), started_at and finished_at (T61) |
| `report` | id, agent_id, task_id, goal, approach, assumptions_json (each with a verdict), proof_json, submitted_at |
| `merge` | id, child_agent_id, target_branch, status (pending review, merged, conflict, rejected), reviewer (parent or me), commit_sha, by_agent_id (who asked), report_id (the report reviewed), feedback (the changes asked for) |
| `permission_rule` | id, scope (agent or project), scope_id, pattern, decision. Backs "Always allow". |

The store is the source of truth. tmux holds only running processes, so everything can be rebuilt after a reboot. The store lives at `~/Library/Application Support/HussHuss/husshuss.db`, beside the UI socket. Migrations are numbered by `PRAGMA user_version`; T19 creates `project`, `session`, `agent`, `conversation`, `message`, `request` and `task`, and the later tables come with the tasks that use them. `request` is keyed by (agent_id, id) because request ids are only unique per agent. Search (T40) reads the `message` rows of each agent's latest conversation, joining an agent message's streamed pieces, with no index yet: T49 folds the pieces and T50 measures.

## 6. Key flows

**Start a session.** Pick a project. agentd creates the session branch from your current branch, plus a worktree for it. It starts the main agent in that worktree, in tmux window `main`. It can write there; your checkout is untouched until Merge session branch.

**Spawn a sub-agent.** The main agent calls `spawn_agent(task, agent_type, writes)`. ControlServer checks the token; there is no limit on depth or on how many work at once (T64, which removed T35's limits of 3 levels and 8 agents). If `writes` is set, WorktreeManager creates a branch and worktree from the last commit on the parent's branch, and runs the setup script. Nothing is committed for it: the parent commits what the worker needs first, and the spawn result says if uncommitted changes were left out. The adapter then launches the agent in a new tmux window, and a task row links the agent to the task.

**Question or permission.** The adapter emits `.request`. The Orchestrator stores it, marks the agent as waiting, pins a card in that agent's chat, raises the Needs you count, and the app posts a notification unless its window is focused. The agent list carries each agent's open requests with when each was asked, so the board's Needs you column lists every agent's, oldest first, each answered in place. Your answer goes through `respond`, and the card stays in the chat in its answered state. A sub-agent's request comes straight to you, never to its parent. A permission card also offers "Allow <tool> this session" and "Allow all this session" (T60): the session, sub-agents included, then runs that tool, or every tool, without asking, and its open requests they cover are allowed at once. Questions and plans still come to you. The list is kept per session in the store (`session.allowed_tools_json`, `["*"]` for every tool), and the `allowTools` UI call replaces it. agentd answers a covered request as soon as it arrives, so it never shows as waiting; the chat records it as "Allowed for this session". The chat's More menu has Ask Before Tools Run, unchecked while every tool is allowed, and the title bar then says "tools run without asking". Checking it again asks for every tool. Every other chat of the session lists the agents waiting for you above its composer, each with a link to its chat, or with the session panel open, shows their cards there.

**Notifications (T39).** The window process diffs each agent list for requests and merges waiting for review that are new. It skips those open when the app starts, and those that arrive while its window is focused, since the status bar shows them.

- **Buttons:** a permission gets Allow and Deny. A single question with up to four options and one choice gets a button per option, and one with no options gets a reply box. A merge gets Approve.
- **Anything else** (several questions or choices, more options, a plan) is answered in the app.
- **Clicking** a notification opens the agent's chat, or the review queue for a merge, opening the window if you closed it.
- **Answered elsewhere:** a notification closes once its request or merge is gone. A merge whose report is replaced gets a new one, so Approve only approves the report it showed. An answer that fails opens the app.

**Message a sub-agent.** You can write in any sub-agent's chat. Its reply goes to its parent like any result, marked as a turn the parent didn't ask for: "The user messaged <name> directly, so this turn wasn't one you asked for. They wrote:" with your message quoted, then the reply. A reply to the parent's own `send_to_agent` comes back unmarked, and a fork's turns go to no one. Sent while it's mid-turn (T59), your message goes straight to a Claude Code agent, which reads it at its next tool call. It comes with a note: the agent decides whether it changes its work in progress (a main agent may tell the sub-agents it affects) or is a separate task to start a sub-agent for. Its parent is told: "While <name> worked, the user also wrote to it", with your words. A message that arrives after its last tool call gets a turn of its own once this one ends. One waiting on your answer reads it after you answer. A Codex agent reads it only when its turn ends; until then its chat and the team drawer show it as queued, and as not delivered if the agent stops first, as a writer does once merged.

**Messages between agents mid-turn (T64).** The same goes for what agents send each other. A parent's `send_to_agent` reaches a busy Claude Code sub-agent at its next tool call, with a note to decide whether it changes its task, or is separate work to do after it or give to a sub-agent of its own. A sub-agent's result reaches a busy Claude Code parent the same way, instead of waiting for the parent's turn to end. Any message that reaches an agent mid-turn also ends its `wait_for_agent` call early: the wait's result says who is still working and that a message follows, so the agent reads it now, acts on it (merging a finished writer starts what was held on it), and waits again. Claude Code agents are told this in their instructions; Codex agents, which read messages only when their turn ends, aren't. The `steer` capability says which CLI reads mid-turn.

**Finish and merge.** The worker commits and calls `submit_work(goal, approach, assumptions, proof?)`. agentd first checks with `git merge-tree` that its branch merges cleanly into its parent's branch as it is now, touching neither folder. If not, the report is refused with the files that conflict, and the worker merges its parent's branch, resolves them and hands in again. With a git older than 2.38 the check is skipped. Its parent is notified, reads the report and diff, and calls `merge_agent`. If review is on (the project's setting, or the agent's or an ancestor's own), the merge waits in the review queue for you: approve, and agentd merges and tells the agent that asked; if the worker hands in a new report meanwhile, the review shows it, and a decision made on the old one is refused; or request changes, with feedback and rejected assumptions, and the worker is sent back while the asker is told. agentd merges into the parent's branch with the report in the commit message. On a conflict, the merge is marked and handed to a worker, or to you. The worktree is removed only after a successful merge or an explicit discard. After a merge the worker stops, and its worktree and branch go unless its folder holds files git doesn't track; those wait for you to discard them. Discard branch says what would be lost first. A new chat in a folder with no git commit asks to set up git (`git init` and the files as the first commit); without it, writers share the folder, one at a time.

**See what a session did (T70).** Files reads only the folders you open (the `files` UI call) and marks what differs from the commit the branch started from, committed or not. Git (`history`) lists every commit since then on the session branch, on its sub-agents' branches that still exist, and on whatever is checked out in the session's worktree, from what isn't committed yet down to the base commit. The base is where git's reflog says the branch was created; once that has expired, it is the last commit shared with the base branch. Both views only read, without git's optional locks, so they never block an agent's own git. They reload when the session's agents start or stop working, when you come back to the window, and every 3 s while one works.

**Fork.** "Fork from here" on an agent message starts a new chat. agentd calls the adapter's `fork(session, at)`, copies the conversation up to and including that message into a new conversation row that records where it came from, and gives the fork its own tmux window. The fork keeps the original's role and place in the tree. The button is off where the CLI can't cut: Codex forks only at the last message of a finished turn. "Edit and fork" on one of your messages forks at the agent message before it and sends your edited text; for your first message it starts an empty chat instead. When the chat has a branch of its own (a writer, or a main agent's session branch), the app asks which worktree the fork uses:
- **Same worktree:** the fork works on the original's branch, in its folder, with the files as they are now. Both chats change the same files. Merging or discarding the branch stops both; it can't be merged while either is mid-turn.
- **New worktree:** a branch and folder of its own, with the files as they were when that message finished, uncommitted ones included. agentd snapshots a worktree agent's folder when each turn starts and after each tool call, as a commit kept under `refs/husshuss/snapshots/<agent>` (removed with its branch), and records which snapshot each message saw. A forked main agent's session branch starts from the original's commit at the message. A message from before snapshots, or whose snapshot git no longer has, forks from the original's last commit, or from its parent's folder once the original's branch is gone.

A forked reader shares its folder. A forked writer stays under the original's parent, which can merge it like any writer of its own. But the fork is yours: its turns aren't sent to that parent, which didn't start it, unless the parent sent it a message with `send_to_agent`. A fork sits under the chat it came from, in the sidebar for a main agent and in the top pane's tree for a sub-agent, and its chat starts with a "Forked from" link.

**Quit and relaunch.** Nothing happens to the agents, because agentd keeps running. On launch the UI reconnects to agentd and renders from the store.

**Reboot.** agentd starts at login and finds no tmux windows, so it marks running agents as stopped. Their history stays readable, and your next message to one calls the adapter's `resume` in a new window first.

- **Cut off or finished.** An agent the restart stopped mid-turn (`running`, `waitingInput` or `waitingPermission`) was cut off. One that was `idle` had finished, and its result was delivered or is held for its parent.
- **Resuming a chat brings back its cut-off sub-agents** (T52), then theirs, all the way down. Each gets a message saying a restart stopped it and it should continue. Finished ones stay ended, and so do forks and sub-agents whose folder was removed.
- **The chat is told in one system message.** It names the sub-agents resumed, any that couldn't be, and the ones that had finished, followed by any results held for it. Results that arrive while the sub-agents are being resumed wait until after the note.
- **The parent can bring back a finished one:** `list_agents` and `get_agent_status` give each ended agent `ended: finished` or `cut off`, and `send_to_agent` resumes it, with the same sub-agents and note.

**Cost (T61, T62).** Every model call is logged with its tokens (input, cached, output), its model and its time. Those calls add up per turn, per agent, per task, and per team message: what the receiver spent until its next message.

- **Every call resends the whole conversation.** The first call is mostly Claude Code's own instructions and tool definitions: about 10.9k tokens for a read-only lead, and 15.8k for one that writes, since the writing tools add about 4.8k. The cache covers most of it, at about a tenth of the price.
- **What a sub-agent costs.** A sub-agent starts with none of the conversation, then re-reads what it needs, commits and reports. Its parent spawns it, waits, reads its work and merges. Measured on the small and medium requests below, that's about 60k–160k more input tokens and 15–30 s more than doing the work directly.
- **The lead delegates only when it pays.** Measured on Claude Code:

  | Request | Read-only lead (input, calls, wall time) | Lead that writes |
  |---|---|---|
  | One file | 125k, 9 calls, 19 s | 32k, 2 calls, 4 s |
  | Two functions with tests | 229k, 15 calls, 42 s | 66k, 4 calls, 12 s |
  | Three small modules | 171k, 12 calls, 45 s | 107k, 6 calls, 29 s |
  | Three large modules | 999k, 36 calls, 267 s | 1,010k, 30 calls, 299 s |

  On large work both leads give each module to a sub-agent and only coordinate.
- **Where a lead's tokens go.** A lead's context only grows, so its own long turn is the biggest cost. In the first version, the writing lead wrote one large module itself while coordinating the other two. Its 21 calls grew from 15.9k to 48.5k input each, 786k in all, against 159k for a sub-agent doing the same module. The run cost 1.53M. So `LEAD` now says: when work is split into parallel pieces, give every M or L piece to a sub-agent. The chat's Show Model Calls (in the More menu, off by default) lists a turn's calls one by one.

## 7. Control socket and MCP

- Each agent gets a random token in its environment when it launches. The MCP shim sends that token with every call, and agentd stores only its hash.
- Scope rules: an agent can reach only its own descendants. The main agent can reach every agent in its session. `merge_agent` merges into the branch the caller owns: a writer merges only its direct sub-agents, the main agent any agent under it, and a reader nothing.
- Tools: `spawn_agent`, `send_to_agent`, `list_agents`, `get_agent_status`, `wait_for_agent`, `stop_agent` (which also stops descendants), `submit_work`, `merge_agent`, `create_task` / `update_task` / `list_tasks`, `ask_user`.
  - `send_to_agent` resumes an ended agent first. A busy Claude Code agent reads the message at its next tool call (T64), a busy Codex agent when its turn ends. The reply goes to the sender, like a result, not to the agent's parent.
  - `stop_agent` stops the agent and everything under it, deepest first. Branches and folders are kept. An agent being stopped can't start sub-agents, and one that finishes starting meanwhile is stopped too.
  - `ask_user` puts a question card in the asking agent's chat and waits for the answer. agentd answers that card itself. The question is withdrawn when the agent's turn ends, or after 30 minutes, inside the CLIs' 31-minute tool timeout.
  - The task list belongs to the session: every agent in it can read and change it. A task is `todo`, `inProgress`, `done` or `failed`, may have an assignee the caller reaches, and may wait for other tasks (`blocked_by`, which can't loop). The session panel and the team drawer show a list with `blocked_by` as its plan's steps (T64): the tasks in a step can run at the same time, each comes one step after the last task it needs, and each says what it needs.
  - `spawn_agent` takes a `task_id`: the new agent becomes the task's assignee and the task goes `inProgress`. Statuses then follow the work: merging the assignee's branch marks its tasks `done`, and discarding it, or its crash, marks them `failed`. The app shows the list above the composer in every chat of the session.
  - `spawn_agent` takes `after`: writers the caller started, or launches it holds, whose work the new one builds on (T55). The launch is held until each is merged into the caller's branch, then starts from there, and that merge's result says so. A discard or crash of one cancels it, and the launches held on it in turn; so does stopping it or its caller. Held launches live in agentd's memory, so a restart drops them.
  - A task's `blocked_by` holds its launch too (T64). `spawn_agent` with the `task_id` of a task whose inputs aren't done waits for the caller's writers on them, started or held, as if they were in `after`, so it starts the moment they're merged. If an input hasn't started, is the caller's own, is done by a reader (never merged) or by a writer the caller didn't start, or failed, the launch is refused with what to do instead.
  - A merge's result lists the caller's writers still at work (no report yet) whose branches don't have the merge. The caller decides whether each needs it, and tells it to `git merge` the caller's branch with `send_to_agent`.
  - The main agent's instructions (T62) tell it to do small work itself, size bigger work S, M or L, and start a sub-agent only with a reason: `parallel`, `context`, `isolation` or `other-cli`. For work in parts it plans the tasks first as a graph (T64): `blocked_by` names the tasks whose output each needs. It starts them all in the same turn in the graph's order, the longest chain's first; a blocked task is held until what it needs is merged. It waits with `wait_for_agent` in the same turn (T47), and checks and merges each writer as its result comes in. It commits before starting a writer or merging, and marks a task it does itself inProgress then done, so the task's cost is measured. A read-only main agent from before T62 keeps the coordinator instructions. A writing sub-agent is told how to finish (commit, then `submit_work`), and that it may split a big task with independent, sizable pieces among sub-agents of its own, plan them as a graph the same way, and merge them before its own report (T64). A read-only sub-agent is told that its last message is its result, and that it may split a broad search or review among read-only sub-agents.
  - `create_task` and `spawn_agent` take a `size` (S, M or L), and `spawn_agent` a `reason`; both are kept with the task. `spawn_agent` refuses a writer of size S from a caller that can write, unless its reason is `isolation` or `other-cli`: a sub-agent adds about 70k input tokens and 20 s of fixed steps. A read-only caller can't do the work itself, so it isn't refused.
  - `spawn_agent` takes a `model`. A CLI that lists its models (Claude Code: opus, sonnet, haiku) takes only those; the agent keeps its model through restarts, resumes and forks. The MCP shim gets its tool list from agentd with a `tools` control call, so `agent_type` offers only the CLIs installed, and the models with a note on when each fits. An agentd from before T63 gives the built-in list.
- Socket: `~/Library/Application Support/<app-name>/control.sock`, mode 0600.
- Results: a sub-agent's result is the last message of its turn, or its completion report if it submitted one in that turn. It goes to the parent's `wait_for_agent` call if one is waiting. Otherwise it arrives as a message: at once if the parent is idle; mid-turn if the parent is a busy Claude Code agent, ending any wait it's in (T64); or, for Codex, at the end of the parent's current turn, unless the parent picks it up with `wait_for_agent` before then.

## 8. Failure handling

| Failure | Behavior |
|---|---|
| CLI process exits unexpectedly | Agent marked failed. The parent gets a message, the task is marked failed, and the worktree is kept. |
| agentd restarts | Runners buffer events and reconnect. agentd rebuilds its state from the store and tmux. Agents whose window is gone are stopped; resuming a chat brings back the sub-agents that were cut off (§6, Reboot). |
| tmux server killed | Agents marked stopped. Your next message resumes one. |
| Merge conflict | The merge is marked as a conflict and sent to the parent's conflict path (§6). |
| Limit reached | `spawn_agent` returns a clear error, and the parent decides whether to queue or wait. |

## 9. Open questions

| # | Question | Settled by |
|---|---|---|
| 1 | Option A or B for each CLI | **Settled:** option A through `agent-runner` for both. Claude Code uses stream-json; Codex uses `app-server`. |
| 2 | How Codex approval requests reach the app | **Settled:** `app-server` server requests (§4.1) |
| 3 | Can each CLI fork from a specific message? | **Settled:** Claude Code at any message; Codex at turn boundaries |
| 4 | Does Claude Code send every prompt to the app, including plans? | **Settled:** yes. Permissions, AskUserQuestion and ExitPlanMode all arrive as `can_use_tool`. |
| 5 | Background helper (`agentd`) or the app alone | **Decided 2026-12-02:** keep the helper |
| 6 | App name, which sets the tmux socket, branch prefix and folder names | **Decided:** `HussHuss` (tmux socket `husshuss`, branch prefix `husshuss/`) |
| 7 | Should agents load your own CLI setup (CLAUDE.md, settings and hooks, your MCP servers and claude.ai connectors), or run isolated with only the app's tools? | **Default: isolated.** A per-project "Use my CLI setup" setting can turn it on later (task T44). Claude Code: `--setting-sources project` skips your settings, hooks, skills, plugins and agents. `--settings` turns off auto-memory and excludes `~/.claude/**` and `~/*.md` from CLAUDE.md loading, which otherwise walks every folder above the worktree. The project's own CLAUDE.md still loads. Codex: agents run with the app's own `CODEX_HOME` (`codex` beside agentd's socket), because Codex reads its global AGENTS.md from there with no switch to skip it (T46). So your `~/.codex` (AGENTS.md, config, MCP servers, hooks, `notify`) is neither read nor written: no agent chats in your history, no trust entries in your config. The app's folder has its own login: you sign in once with `CODEX_HOME=<that folder> codex login`, and a Codex agent that starts signed out fails with that command. A chat from before is copied over from `~/.codex/sessions` the first time it resumes or forks. Apps, plugins, hooks and memories stay off. |

## 10. Risks

- **CLI changes:** both CLIs update often and their flags can change. Mitigations: the contract test suite, a version check in `setup.sh`, and adapters that report unsupported versions clearly.
- **Hidden fork flag:** Claude Code's `--resume-session-at` isn't documented and could disappear. Mitigation: the transcript-copy fallback, with both covered by the contract tests.
- **Experimental Codex protocol:** `app-server` is marked experimental. Mitigation: pin to the schema generated by `codex app-server generate-json-schema`, and check it in `setup.sh`.
- **Background helper complexity:** it adds a second process and the LaunchAgent setup. It's the price of agents that keep working while the app is closed.
- **Electron's `RunAsNode` fuse:** hardening guides often turn it off, but the helpers need it (§3.5). If it's ever turned off, the helpers need their own Node.
- **Disk use:** many worktrees, each running its setup script. Mitigations: cleanup after merge and a running-agent limit of 8.

### Antigravity provider warnings

During an agy turn, agentd watches new diagnostics in the agent's own `agy/logs/<agent>.log`. On the first observed HTTP 503, agentd requests cancellation of the live turn and offers a handoff in the chat and on the Needs you board. The offer survives cancellation. A quota diagnostic also offers a handoff. A bare 429 is insufficient. Monitoring runs locally and sends no model messages.

The user can switch to another installed CLI or dismiss the offer. Waiting is an option only for a live quota warning. A failed turn leaves a warning that can be dismissed. Progress or a new turn clears the warning, and stale actions are rejected. A switch uses the existing manual handoff checks and task context, or chat context when there is no active task. Warnings stay in memory and are never automatic routing approvals.

### Choosing context at handoff

Once a handoff is requested, agentd selects the context independently of provider routing. It estimates the portable conversation at four UTF-8 bytes per token. Set `HUSSHUSS_HANDOFF_HISTORY_TOKENS` in the daemon environment to change the default limit of 20,000 estimated tokens. This provisional cutoff sits between the 10k and 25k Codex samples. It is not a provider context limit.

- **D** at or below the limit sends task details and the available conversation, including tool inputs, outputs and recorded answers. Older handoff prompts and history lookup results are excluded to avoid recursive replay.
- **I2** above the limit sends task details, maintained notes, the last active-owner checkpoint and a count of pending instructions. The agent can save notes and a short checkpoint together with `update_task`. The handoff prompt directs it to read pending pages before editing. This is a prompt instruction, not a filesystem lock. Without a checkpoint all preceding user and parent instructions are pending.
- `handoff_history` reads only the caller’s own transcript as of its last switch. Use `scope: pending` for instructions, or `scope: all` with an optional literal query for older decisions and evidence. Pass the returned `next` offset until it is null. Switching owners clears the old checkpoint. No extra model call is made by the daemon to summarize or classify history.

A handoff keeps the picked model when the CLI stays the same. If the new CLI can't start, the chat goes back to the old one, idle, and an agent waiting for it is told the task is unfinished. Results that arrive during the switch, and messages you send then, go to whichever CLI it ends up on. A fork at a message from before a handoff starts from the CLI session that wrote it (`handoff.previous_session`).

**Picking a model in a chat (T69).** The model and effort dropdowns under the message box list the models of every CLI that's signed in, asked from the CLIs when the window opens and each time you come back to it. A model of the chat's own CLI applies at once, mid-turn too. Another CLI's waits for your next message (`AgentInfo.next`), and then agentd hands the chat over as above, without a task (`handoff.task` is null): the new CLI gets the history and your message as one prompt (`OutgoingMessage.prompt`), and the chat shows only your message. Above the limit it gets the end of the conversation, up to a quarter of the limit, and reads the rest with `handoff_history`. A message you send while a turn runs still goes to the CLI running it. A runner from a build before the picker doesn't take the change, so its agent restarts, between turns only.

A task belongs to its assignee while that agent runs. Once the agent has ended, anyone in the session can take or close its task, and `spawn_agent` can give it, or a failed one, to a new sub-agent. Whoever started a sub-agent can also close a task it left open when its turn ended.
