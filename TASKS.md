# Build tasks

The spec is [improved-prompt.md](improved-prompt.md). Each task is one reviewable change.

**How to use:** a task can start once everything in its _Needs_ list is done. When you finish one, tick it and add the commit hash. If a task turns out bigger than one change, split it here before starting. Stop at the two **⏸ Stop** points and wait for my approval.

---

## Phase 0: Environment

- [x] **T01** Install tmux. _Done 2026-12-02: tmux 3.8 via Homebrew; start, send, read and kill test passed on a dedicated socket. Commit 96c0629._
- [x] **T02** Install and sign in to the Claude Code and Codex CLIs. _Done 2026-12-02: Claude Code 2.1.331 and Codex 0.173.0 via Homebrew, both signed in. Commit 96c0629._
- [x] **T03** Write `scripts/setup.sh`, safe to run more than once. It checks: the tmux version; the app's tmux server (`-L <app-name>`) with its own config (`-f`); a start, send, read and kill test; both CLIs installed and signed in (`claude auth status`, `codex login status`); git; Node and npm. It prints a pass/fail report and asks before installing anything. _Done 2026-12-02: `scripts/setup.sh` and `config/tmux.conf`; all 11 checks pass. Commit 96c0629._

## Phase 1: Spikes and design doc

These spikes are throwaway scripts, not app code.

- [x] **T04** Spike: Claude Code in tmux. Run it in stream-json mode inside a tmux window, send it a message, capture the events, and route a permission prompt through `--permission-prompt-tool`. Also try interactive mode (option B). Write down what works. _Needs: T03_ _Done 2026-12-02: see spikes/FINDINGS.md. Commit 96c0629._
- [x] **T05** Spike: Codex in tmux. Same as T04 using `exec --json`, and also try `app-server`. Find out how approval requests reach the app. _Needs: T03_ _Done 2026-12-02: `app-server` chosen; see spikes/FINDINGS.md. Commit 96c0629._
- [x] **T06** Spike: fork from a specific message. Claude Code: a cut-down transcript plus `--resume` / `--fork-session`. Codex: `fork` / `exec fork`. Report what's possible for each. _Needs: T03_ _Done 2026-12-02: Claude Code at any message, Codex at turn ends; see spikes/FINDINGS.md. Commit 96c0629._
- [x] **T07** Finish [DESIGN.md](DESIGN.md): settle its open questions (§9) with what T04–T06 found, update the adapter mapping (§4.1), and confirm or drop `agent-runner`. The `agentd` helper is already decided. **⏸ Stop for my approval.** _Needs: T04–T06_ _Done 2026-12-02: DESIGN.md v1; working name HussHuss; agents isolated by default. Commit 96c0629._

## M1: One Claude Code agent in the chat UI

- [x] **T08** Create the app project in a git repo: Electron, React and TypeScript, with a test setup and the targets DESIGN.md settles on (`agentd`, `agent-runner`, the MCP shim), packaged so it runs without development tools. _Needs: T07_ _Done 2026-12-03 in Swift, redone the same day in Electron (DESIGN.md §2.1, §3.5): electron-vite, electron-builder, and Vitest running on Electron's Node 24; pinned toolchain checked by `scripts/setup.sh`; HussHuss.app packages, launches, and its helpers run with no Node installed. Commit 137dfc0._
- [x] **T09** tmux layer: the dedicated server with its own config; create and kill windows; read events in control mode; send input through paste buffers. Tests. _Needs: T08_ _Done 2026-12-03: `Tmux`, `TmuxServer` and `TmuxControlClient` now in `src/core/tmux/` (ported from Swift); 9 tmux tests pass on a private socket per test (5 runs out of 5). Commit 98fc694._
- [x] **T10** The common agent interface: operations, event types and capabilities, plus a contract test suite that runs against a fake adapter. _Needs: T08_ _Done 2026-12-03: `src/core/agent/` (ported from Swift); 11 contract checks pass against three fake subjects, and a deliberately broken fake fails them. Changes from the sketch are listed in DESIGN.md §4. Commit effd135._
- [x] **T11** Claude Code adapter that implements the interface and passes the contract tests. _Needs: T09, T10_ _Done 2026-12-03: `ClaudeCodeAdapter` (`src/core/agent/claude/`) starts `agent-runner` (`src/runner/`) in a tmux window; the runner speaks stream-json, renders the pane, takes pane input and answers, and sends `AgentEvent`s back over a per-session Unix socket (`src/core/agent/runner-link.ts`; moves to agentd's control socket in T15). Message ids are `<API message id>:<block index>`, mapped to transcript uuids for `--resume-session-at`. The 11 contract checks pass against real Claude Code (haiku, two runs; `HUSSHUSS_REAL_AGENTS=1 npm test -- src/core/agent/contract.test.ts -t "contract: Claude Code"`). Commit db02c8d._
- [x] **T12** Chat UI: streaming markdown messages, code blocks with copy, collapsible tool calls, file diffs, and the composer (Enter sends, Shift+Enter for a new line, stop button). _Needs: T10_ _Done 2026-12-03 against `FakeAgentAdapter` in the window process over IPC (`src/main/chat.ts`, preload `src/preload/`, sandboxed renderer); `react-markdown` + `remark-gfm`; open requests show as a placeholder line until T13. Events fold into a transcript in `src/renderer/transcript.ts`, unit-tested. Commit c655364._
- [x] **T12a** Integrate T11 and T12: agentd owns the agents and serves the window over a UI socket; a sidebar lists the agents. _Needs: T11, T12_ _Done 2026-12-04: `src/agentd/` serves the UI protocol (`src/core/ui-protocol.ts`) on `~/Library/Application Support/HussHuss/ui.sock`; the window (`src/main/agents.ts`) starts agentd detached and replaces one from another build only while no agents run. Checked in the window against real Claude Code: tool call and streamed reply, a permission request that survives a window restart, and Stop withdrawing it. Shortcuts: agentd is not a LaunchAgent yet, and keeps events in memory until T19. Commit dfb2a11._
- [x] **T13** Response cards: permission, multiple choice, free text and plan approval. Pinned above the composer and wired to `respond`, with an answered state. _Needs: T11, T12_ _Done 2026-12-04 (commit 6b700d1): `src/renderer/RequestCard.tsx`; each open request gets a card above the composer, and its transcript line says how it ended (Allowed, the answer given, Changes requested…). agentd records answers given through HussHuss on the `requestResolved` entry; a request answered in the terminal or withdrawn reads "Closed". Checked in the window: all four cards against the fake agent, and Allow against real Claude Code. Skipped: a reason field on Deny._
- [x] **T14** Raw terminal toggle showing the agent's tmux pane through xterm.js, and a "Copy attach command" action. _Needs: T09, T12_ _Done 2026-12-04: each view is its own tmux control-mode client on a grouped session (`src/core/tmux/pane-view.ts`): a screen snapshot, then `%output` bytes; keys go back with `send-keys -H`. agentd serves it per connection; xterm.js 6 in `src/renderer/TerminalView.tsx`. The attach command is `<tmux> -L husshuss attach -t agents:@N`. Report: `reports/T14.md`. Commit 0e39d99._

## M2: Spawn test with three sub-agents

- [x] **T15** Control socket and MCP server added to agents with `--mcp-config`. Minimal tools: `spawn_agent`, `wait_for_agent`, `list_agents`. Results are delivered to the parent. _Needs: T11_ _Done 2026-12-04: `control.sock` (0600) beside `ui.sock`, one `{token, tool, args}` call per connection, callers known by token hash. The MCP shim (`src/mcp/`, no SDK) reaches Claude Code through `--mcp-config` + `--allowedTools mcp__husshuss`, with the token inherited from the env. Results go to `wait_for_agent`, or else to the parent as a `system` message, held until the parent's turn ends. Sub-agents are indented under their parent in the sidebar. Shortcut: sub-agents share the parent's folder until T22. Report: `reports/T15-T16.md`. Commit 56bb713._
- [x] **T16** Spawn test: the main agent splits a small job into three parts. Three sub-agents run at the same time in their own tmux windows, and all three results come back. Record the outcome here. _Needs: T15_ _Done 2026-12-04 with real Claude Code: the lead spawned `sum-1-100`, `fib-10` and `vowels` (tmux windows @9–@11), and they ran at the same time. It then waited on each and got 5050, 55 and 5, all correct. The in-app run found results delivered twice when a sub-agent finished before `wait_for_agent`; this is fixed and covered by a test. Report: `reports/T15-T16.md`. Commit 56bb713._

## M3: Codex adapter

- [x] **T17** Codex adapter that implements the interface, passes the same contract tests, and gets the MCP tools through `-c`. _Needs: T05, T09, T10_ _Done 2026-12-04: `src/core/agent/codex/` runs `codex app-server` through agent-runner. The runner reports the thread id Codex picks before launch resolves. The contract suite passes against real Codex (9 checks; question and plan skipped because those capabilities are off). The MCP tools go in the thread's `config` as JSON rather than `-c`, because `-c` splits keys at every dot; the token reaches the shim through `env_vars`. Apps, plugins and the user's own MCP servers are off. agentd offers only installed CLIs, and the window shows "New Codex chat". Report: `reports/T17.md`. Commit 5b7eb4b._
- [x] **T18** Agent type picker in the UI, and a smoke test where a Claude Code main agent starts a Codex sub-agent. _Needs: T15, T17_ _Done 2026-12-04: one New chat button per installed CLI (agentd reports its kinds in `hello`), and the chat header names the CLI. `spawn_agent` takes `agent_type` (`claude-code` or `codex`, defaulting to the caller's kind). Smoke test in the app: a Claude Code lead started a Codex sub-agent, its `ls` permission was allowed from the sub-agent's card, and the lead's `wait_for_agent` got the folder listing. Report: `reports/T18.md`. Commit 7754fa0._

## M4: Persistence and reattach

- [x] **T19** SQLite store (Node's built-in `node:sqlite` preferred, so the app ships no native modules), holding projects, sessions, agents, conversations, messages, requests, tasks and fork lineage. Migrations and tests. _Needs: T08_ _Done 2026-12-04: `src/agentd/store.ts` on `node:sqlite` (no native module), `husshuss.db` beside the UI socket, migrations by `PRAGMA user_version`. agentd records every launch and event there and serves backlogs from it; tokens are stored only as sha256. `report`, `merge` and `permission_rule` come with T26–T28. Report: `reports/T19.md`. Commit 8c70b81._
- [x] **T20** Reattach on launch: find the running agents on the app's tmux server, reconnect their event streams and rebuild the UI. Quitting the app leaves agents running. _Needs: T11, T19_ _Done 2026-12-04: runners connect to agentd's runner socket and get their token there; they buffer and reconnect when agentd goes, and a new agentd reattaches them from the store and tmux. Checked with real Claude and Codex (kill -9 and SIGTERM, idle, mid-turn, with a card open) and an app relaunch. Report: `reports/T20.md`. Commit 133aa1e._
- [x] **T21** Resume after a reboot: history loads from the store, and `resume` starts a new process for the stored session. _Needs: T20_ _Done 2026-12-05: agentd loads every agent from the store; ones whose process is gone are marked ended with an "ended" entry. Ended chats keep their history and show a Resume button, which calls the adapter's `resume` in a new window with a new token; the pane prints the old conversation first. Held sub-agent results are now stored (migration 2). Checked with real Claude and Codex after a simulated reboot, and in the app. Report: `reports/T21.md`. Commit bb5bf4c._

## M5: Worktrees and merging

- [x] **T22** Worktree manager: create and remove a worktree and branch outside the repo, with branch names like `<app-name>/<agent-name>-<short-id>`, and commit the parent's work in progress before branching. Tests. _Needs: T08_ _Done 2026-12-05: `src/agentd/worktrees.ts`. `create(from, name, id)` commits the parent's work in progress (`--no-verify`, also a first commit in a repo with none), then adds branch `husshuss/<slug>-<8 hex>` in `<root>/<repo name>/<slug>-<8 hex>`, branching from the parent's own branch even when the parent is itself a worktree. `remove` deletes the worktree and branch only once the branch is merged into a given branch and the worktree is clean, or with `discard`. Git work is serialized per repo, since parallel spawns race for `index.lock`. Not wired into `spawn_agent` yet: before T23 the parent is your own checkout, which the app must not commit to. T23–T24 wire it in. Report: `reports/T22.md`._
- [ ] **T23** Session branch: created when a session starts. The main agent reads from it in read-only mode, and the app has a "Merge session branch" button. _Needs: T15, T22_
- [ ] **T24** The `writes` flag on `spawn_agent`. Read-only agents are enforced through each CLI's read-only mode. _Needs: T23_
- [ ] **T25** Per-project setup script that runs in every new worktree. _Needs: T22_
- [ ] **T26** Completion report: a `submit_work` tool for goal, approach and assumptions. The report is stored and required before a merge. _Needs: T15, T19_
- [ ] **T27** `merge_agent`: the app runs the git merge and puts the report in the commit message. Conflicts go to a worker to fix, or to me. _Needs: T22, T26_
- [ ] **T28** Review setting, per project and per agent. Review queue with the report and diff side by side: approve, reject single assumptions, or request changes. _Needs: T27_
- [ ] **T29** Cleanup of merged or discarded worktrees, never deleting unmerged work without asking. For a project that isn't a git repo: offer `git init`, otherwise allow one writing agent at a time. _Needs: T22_

## M6: Forking

- [ ] **T30** Fork from any message: a new conversation, the context cut through the adapter's `fork`, and its own tmux window. The action is disabled when the agent can't do it. _Needs: T06, T11, T19_
- [ ] **T31** Edit one of my messages before forking from it. _Needs: T30_
- [ ] **T32** Forks follow the worktree rules: a forked worker gets a new worktree, and a forked main agent gets a new session branch. Lineage shows in the sidebar, with a "Forked from" link at the top of the fork. _Needs: T23, T30_

## M7: Sub-agents and coordination

- [ ] **T33** The full MCP toolset: `send_to_agent`, `get_agent_status`, `stop_agent` (which stops all descendants), `ask_user`, and the task tools. An agent can only reach its own descendants, except the main agent, which can reach any agent. _Needs: T15, T19_
- [ ] **T34** Main agent as a read-only coordinator: its instructions, and its task list through `create_task` / `update_task` / `list_tasks`. _Needs: T24, T33_
- [ ] **T35** Limits enforced by the app: maximum depth 3 and at most 8 agents at once. _Needs: T33_
- [ ] **T36** Message any sub-agent directly, with the parent told that I did. A sub-agent's requests come straight to me. _Needs: T13, T33_
- [ ] **T37** Agent tree in the collapsible top pane with status dots, and the task list above the composer. _Needs: T33, T34_
- [ ] **T38** Status bar: agent counts, the Needs you count opening the inbox, and the Review count opening the queue. Each item is hidden when it's zero. _Needs: T28, T36_

## M8: Polish

- [ ] **T39** macOS notifications with answer buttons for questions, permission prompts and merges waiting for review. _Needs: T38_
- [ ] **T40** Search across conversations, and a quick switcher. _Needs: T19_
- [ ] **T41** Keyboard shortcuts, and a minimalist visual pass: native controls, color only for status. _Needs: T37, T38_
- [ ] **T42** Run every acceptance check in improved-prompt.md and fix what fails. **⏸ Stop and show me the results.** _Needs: T01–T41_

## Experimental

- [ ] **T43** Proof of completion in reports, behind a per-project setting. When it's on, a missing or failing proof blocks the merge. _Needs: T26_
- [ ] **T44** Per-project "Use my CLI setup" setting: when on, agents load your CLAUDE.md, settings, hooks and your own MCP servers. Off by default. _Needs: T11, T17_
