# Spike findings (T03–T06)

Run 2026-12-02 on Claude Code 2.1.331 and Codex 0.173.0, using Claude Haiku and Codex's default model on low effort. Every CLI ran in a clean environment (`env -i` with a fixed PATH), the way the background helper will launch them. The scripts in this folder are throwaway; raw traffic is in `out/`.

## Results

| Check | Claude Code | Codex |
|---|---|---|
| Structured two-way mode | ✅ `-p` with stream-json in and out | ✅ `codex app-server` (JSON-RPC over stdio) |
| Several turns in one process | ✅ | ✅ |
| Streamed text | ✅ `stream_event` text deltas | ✅ `item/agentMessage/delta` |
| Permission prompt to the app | ✅ `can_use_tool` control request (with `--permission-prompt-tool stdio`). Deny with a reason works, and the model follows it. | ✅ `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`, answered accept or decline |
| Question card | ✅ AskUserQuestion arrives as `can_use_tool`; answered by returning `answers` | ⚠️ The built-in `request_user_input` is off by default. Use the app's `ask_user` MCP tool. |
| Plan approval | ✅ ExitPlanMode arrives as `can_use_tool` with the plan text. Deny with a message means "request changes". | ❌ Not available, only plan-progress updates, so the capability is off |
| Interrupt and keep the process | ✅ `interrupt` control request | ✅ `turn/interrupt`; the turn ends with status `interrupted` |
| Read-only agent | ✅ `--tools Read,Grep,Glob` removes the write tools entirely | ✅ `sandbox: read-only` with `approvalPolicy: never` |
| App MCP tools injected | ✅ `--mcp-config <json> --strict-mcp-config`; `AGENT_TOKEN` env reaches the shim | ✅ `-c mcp_servers.app.*`. Each tool call first asks for approval (`mcpServer/elicitation/request`), which the adapter should auto-accept for the app's own server. |
| Fork at a specific point | ✅ `--resume <id> --resume-session-at <message-uuid> --fork-session` (a hidden flag). Copying a cut-down transcript also works. | ✅ `thread/fork` with `lastTurnId` (turn boundaries only) |
| Original unchanged after a fork | ✅ | ✅ |
| Runs in tmux through `agent-runner` | ✅ app input, pane input, answering a permission in the pane, readable transcript | Not run in tmux; same pipe mechanism, tested directly |
| Long and pasted input in the pane | ✅ after the raw-mode fix: a 4350-char, 62-line paste reached Claude Code intact (see below) | Same runner code; not run against Codex |

## Gotchas found

1. **Inherited environment leaks.** This shell has `ANTHROPIC_BASE_URL`, `CLAUDECODE` and about 30 other host variables. Agents must start from a clean environment, never the app's own.
2. **claude.ai connectors load by default.** Even with `--setting-sources project`, Claude Code loaded Drive, Gmail, Calendar and Docs connectors. Use `--strict-mcp-config`. Codex likewise started 8 MCP servers from the user's `~/.codex/config.toml`.
3. **Paths with spaces.** "Application Support" broke the first tmux launch. Every path passed to tmux must be shell-quoted. `remain-on-exit on` kept the dead pane, which is how the error was visible.
4. **Pasting into the pane (resolved 2026-12-03).** A 3000-character paste never arrived: macOS cuts terminal input lines at 1024 bytes and dropped the Enter. Fixed by putting the pane's terminal in raw mode and turning on bracketed paste; see the next section.
5. **MCP handshake.** Both CLIs first send `server/discover`, a newer MCP draft, and fall back to `initialize` when it returns "method not found". The shim must answer unknown methods with an error rather than hang.
6. **Hidden fork flag.** `--resume-session-at` doesn't appear in `claude --help`. Keep the transcript-copy method as a fallback and cover both in the contract tests.
7. **Plan mode writes a plan file** to `~/.claude/plans/` and runs read-only shell commands without asking.
8. **Read-only agents need AskUserQuestion listed (2026-12-04).** `--tools Read,Grep,Glob` also removes AskUserQuestion, so the agent can't ask. `--tools Read,Grep,Glob,AskUserQuestion` brings it back, though init's `tools` list still shows only Glob, Grep and Read.

## Pane input spike (2026-12-03)

`runner.py` now sets the pane's terminal to raw mode (termios: no ICANON, ECHO, ISIG, IEXTEN, ICRNL, IXON; OPOST kept so output newlines still work), turns on bracketed paste (`ESC[?2004h`), and edits the line itself. It restores the terminal on exit, SIGTERM and SIGHUP. `paste_test.py` drives it in tmux and compares SHA-1s of what was sent and what the CLI received.

| Case | Result |
|---|---|
| Typing with Backspace; UTF-8 (é 🙂 ü) | ✅ exact |
| Typed prefix + bracketed paste, 2970 chars | ✅ one message, exact |
| Bracketed multi-line paste: 50 lines / 4 KB, and 500 lines / 50 KB | ✅ one message each, newlines kept |
| Unbracketed `paste-buffer` 2970 chars; `send-keys -l` 4970 chars | ✅ exact (no length limit any more) |
| Backspace after a paste | ✅ removes the whole paste |
| Ctrl-U; Ctrl-C with no turn running | ✅ clears the line |
| Ctrl-C while a turn streams | ✅ sends `interrupt`; turn ends `error_during_execution`; the next message works |
| App inbox, 2970 chars | ✅ exact |
| Real Claude Code (haiku): 4350-char, 62-line paste ending in a code word | ✅ answered with the code word |

In the pane a paste shows as `[pasted N chars, L lines]`, and long typed lines are cut to 120 chars plus the length; the full text goes to the CLI and the app. The runner now emits `runner_started` once it is ready for input.

Known limits, fine for the real runner to keep or fix later:
- While the agent is streaming a line, the input line is hidden; keystrokes are kept and it reappears when the line ends.
- A multi-line paste without bracketed paste (a terminal that ignores `ESC[?2004h`) sends one message per line. tmux supports bracketed paste, so this only matters outside tmux.
- Arrow keys and other escape sequences are ignored; there is no cursor movement or history.

## Not tested

- Option B, the interactive full-screen CLI in tmux. Option A covered every requirement, so B wasn't needed.
- Codex through the runner inside tmux. The app-server pipes were tested directly; the runner path is the same mechanism.
- Turning on Codex's built-in `request_user_input`, which may sit behind an experimental flag. `ask_user` covers questions for both CLIs.

## Files

`claude_driver.py` (T04 scenarios), `runner.py` and `tmux_runner_test.sh` (T04 in tmux), `codex_driver.py` (T05, plus the Codex fork), `claude_fork.py` (T06 for Claude Code), `mcp_shim.py` (stand-in for the app's MCP tools), `paste_test.py` and `fake_cli.py` (pane input spike), `out/` (raw traffic and the Codex protocol schema).
