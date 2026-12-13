# T62: a lead that writes, and delegates only when it pays

You saw the lead hand even tiny writes to sub-agents, and asked to optimize token use against parallel work. A new chat's lead now reads and writes. It does small and medium work itself, and starts sub-agents only for a reason it has to name.

## Done

- **New chats start a lead that writes**, in the session's own worktree and branch, so your checkout is untouched until Merge session branch. Older chats keep the read-only coordinator they were started with.
- **Its instructions** (`LEAD`):
  - a sub-agent starts with none of the conversation and re-reads what it needs, so it costs tokens;
  - do small work yourself;
  - size each task first: S, M or L;
  - delegate only for one of four reasons:
    - `parallel`: sizable, independent pieces;
    - `context`: a broad read that would fill your context;
    - `isolation`: a risky change kept on its own branch;
    - `other-cli`: another CLI, for example Codex reviewing Claude's work;
  - commit before starting a writer or merging.
- **`size` and `reason`** on create_task and spawn_agent. They're stored with the task and shown in the session panel next to what it actually took.
- **A gate on small writers.** spawn_agent refuses a writer of size S from a caller that can write it itself, unless the reason is `isolation` or `other-cli`. The refusal says: do it yourself.
- **Claude Code's own sub-agents are off** for agents that write (`--disallowedTools Task Agent`). They were invisible on the board and cost tokens the same way. Codex's were already off.
- **A task the lead does itself is measured.** The lead marks it inProgress, which makes it the lead's, and then done. `assignee` also takes "me".

## Evidence

Every run is on Claude Code, in the dev app with a test agentd. Each request ran once with the old read-only lead and once with the new lead, and the numbers are the app's own (T61). Input counts every agent's input tokens, with how many were cached in brackets. Calls is model calls. Wall time is from your message to the lead's last reply.

| Request | Lead | Agents | Input (cached) | Output | Calls | Wall time |
|---|---|---|---|---|---|---|
| Create one.txt | read-only | 2 | 125.3k (95.4k) | 1.8k | 9 | 19 s |
| | **writes** | 1 | **31.7k** (27.2k) | 177 | 2 | **4 s** |
| mul and sub with tests, README | read-only | 2 | 228.6k (214.9k) | 5.5k | 15 | 42 s |
| | **writes** | 1 | **65.7k** (60.2k) | 973 | 4 | **12 s** |
| Three small modules with tests | read-only | 2 | 170.7k (147.0k) | 5.1k | 12 | 45 s |
| | **writes** | 1 | **106.6k** (98.2k) | 3.1k | 6 | **29 s** |
| Three large modules with tests | read-only | 5 | 998.5k (868.0k) | 83.5k | 36 | 267 s |
| | writes, first version | 3 | 1,527.8k (1,396.6k) | 103.7k | 37 | 350 s |
| | **writes, fixed** | 4 | **1,010.4k** (878.7k) | 99.1k | 30 | **299 s** |

- **Small and medium:** the new lead did the work itself, with 3–4 times fewer tokens and in a quarter to a half of the time.
- **Three small modules:** it judged them small enough to write itself, which was still cheaper and faster than one sub-agent.
- **Three large modules:**
  - **First version:** the lead started two sonnet sub-agents and wrote the third module itself. That turned out to be the most expensive choice. Its own context grew from 15.9k to 48.5k tokens a call, and each later call (waiting, checking, merging) re-sent it: 786k for the lead alone. Done as a sub-agent in the read-only run, the same module cost 159k.
  - **Fix:** the lead's instructions now say that when work is split into parallel pieces, every M or L piece goes to a sub-agent and the lead only coordinates.
  - **Rerun:** it sized all three L, gave each to a sonnet sub-agent, and spent 237k itself. That's level with the read-only lead.

![The session panel: each task's size and reason, and what it took](img/t62-panel.png)

### Two sub-agents working together

You asked to see how two sub-agents collaborate. Sub-agents talk only to the agent that started them, so siblings work together through the lead. Two runs:

- **One after the other** (69 s, 429k tokens): the report writer was held with `after` until the shapes writer's work was merged, then built on it. 20 tests passed. It needed nothing more, so they never talked.
- **Asking for what it needs** (97 s, 562k tokens): the request said the report writer decides which helpers it needs from shapes.py and asks for them. What happened:
  1. The lead started both writers at once.
  2. The report writer drafted against a spec and reported what it needed: `from_dict`, `kind` and `dimensions()`.
  3. The lead passed that to the shapes writer as a follow-up. The shapes writer added them with tests and reported back.
  4. The lead merged shapes.py and told the report writer, which merged it in, checked it and finished.

  23 tests passed, and report.py has no shape code of its own. The message table is in the T61 report.

![Flow: the lead passes the report writer's request to the shapes writer, and the merge back. Each message shows what its receiver spent.](img/t62-flow.png)

### Fixes from these runs

- **The lead couldn't take its own task.** It gave `assignee: "main"`, which was refused, so the module it wrote itself wasn't measured. It now gives `"me"`, or just marks the task inProgress.
- **An agent's connection dropped on some characters.** A JSON parser's tests contain U+2028 and U+2029, which JSON keeps as they are and Node reads as line breaks. agentd got the message in pieces, failed to read it and dropped the agent's connection, and the agent stalled for 40 minutes. Every message between agentd, the runners, the app and the tool server now escapes them, and a test sends both through the real runner connection.
- **Cost figures.** The instructions and the small-writer refusal used to say a sub-agent adds about 70k tokens and 20 s. Measured on the one-file request, it's about 90k and 15 s, and they now say so.
- `npm test`: 21 files, 177 passed, 5 skipped. Typecheck is clean.

## Issues still open

- **Codex** as a writing lead is untested until HussHuss's Codex is signed in (T46). The test for both CLIs is still owed.
- **One run each.** Model output varies from run to run, so the numbers are a guide, not a benchmark. Wall times also depend on how fast the model streams.
- **The gate can be talked around.** Your first collaboration request asked for two sub-agents, and the lead sized each small writer S with reason `isolation` to get past the gate. That's what you asked for there, but the gate can't tell that case from a lead that's just avoiding work. In the second run it chose M and `parallel`.
- **Permission prompts take the most room in Flow.** With "Allow all this session" off, every Write and Bash is a pair of arrows. Flow has no filter to hide them.
