# T64: faster teams

## Done

1. **No limits on sub-agents.**
   - Any agent can start sub-agents at any depth.
   - Any number can work at once.
   - T35's limits (3 levels, 8 at once) are gone from agentd, the `spawn_agent` description and DESIGN.md.
2. **Sub-agents can split their own work.**
   - **Writers.** Their instructions now say they may split a big task with independent, sizable pieces among sub-agents of their own. They plan those pieces as a graph and merge them before their own report.
   - **Read-only sub-agents.** Before T64 they got no instructions. Now they're told that their last message is their result, and that they may split a broad search or review among read-only sub-agents.
3. **A plan as a graph.**
   - **Planning.** Every agent that splits work is told to plan it in the task list first:
     - each task's `blocked_by` names the tasks whose output it needs;
     - all tasks start in the same turn, in the graph's order, with the longest chain's first;
     - no piece starts before what it needs is done.
   - **Holding.** agentd holds a blocked task's sub-agent. `spawn_agent` with the `task_id` of a task whose inputs aren't done is held on the caller's writers of those inputs, as if they were in `after`, and starts the moment they're merged.
   - **Refusals.** `spawn_agent` refuses, and says what to do instead, when an input:
     - hasn't started;
     - is the caller's own task;
     - is done by a reader;
     - is done by a writer the caller didn't start;
     - failed.
   - **In the app.** The session panel and the team drawer's Tasks tab show a task list that has `blocked_by` as numbered steps. Tasks in one step can run at the same time, and each task says what it needs.
4. **Messages arrive mid-turn.**
   - **What reaches a busy Claude Code agent at its next tool call** (the user's messages already did, since T59):
     - a parent's `send_to_agent`;
     - a sub-agent's result.
   - **The note that comes with it.** It asks the agent to decide whether the message changes its work, or is separate work to do after its task or give to a sub-agent of its own.
   - **Waits end early.** Any message that reaches an agent mid-turn also ends its `wait_for_agent` call. The wait's result says who is still working and that a message follows. The agent then acts on it, for example merging a finished writer so what was held on it starts, and waits again.
   - **Codex.** A Codex agent still reads messages when its turn ends, so its instructions don't claim otherwise. A new `steer` capability tells agentd which CLI reads mid-turn.

## Evidence

**Live run on Claude Code** (writing lead, test agentd built from these changes only). The request had three parts:
- shapes.py with tests;
- SHAPES.md, which needs shapes.py;
- a geo package with vector.py and matrix.py, to be given to one sub-agent that splits it.

It took 101 s, finished all 5 tasks, and the result passes 63 tests.

| Agent | Depth | Model | Input | Output | Calls |
|---|---|---|---|---|---|
| lead | 0 | default | 199.3k | 5.1k | 9 |
| geo | 1 | default | 220.0k | 4.3k | 10 |
| vector | 2 | sonnet | 100.3k | 7.2k | 5 |
| matrix | 2 | sonnet | 105.8k | 7.0k | 5 |
| **All** | | | **625.4k** | **23.6k** | **29** |

**Timeline:**

| Time | What happened |
|---|---|
| 01:03:34 | You sent the request. |
| 01:03:38–01:03:41 | The lead planned three tasks: shapes (S, itself), geo (L), and SHAPES.md (S, itself, blocked by shapes). |
| 01:03:47 | The lead started geo. |
| 01:03:52–01:04:04 | geo planned its own two tasks and started vector and matrix on sonnet. |
| 01:03:49–01:04:09 | Meanwhile, the lead wrote shapes.py (12 s), then SHAPES.md once shapes.py was done (8 s, step 2). |
| 01:04:36 and 01:04:39 | vector and matrix handed in their reports. |
| 01:04:41 | geo merged vector. Matrix's result reached geo mid-turn, while geo was still merging vector. Before T64 it would have waited for geo's turn to end. |
| 01:04:45 | geo merged matrix. |
| 01:05:05 | geo reported. |
| 01:05:06 | The lead merged geo. |
| 01:05:16 | Done. |

![The session panel's tasks as the plan's steps](img/t64-steps.png)

**Checks:**
- **On a copy with only these changes:**
  - `npm run typecheck`: clean;
  - `npm test`: 181 passed, 5 skipped;
  - `electron-vite build`: OK.
- **In this folder, together with another session's uncommitted work:** 185 passed.
- **New tests:**
  - starts sub-agents past the old limits (depth 4, and 9 at once);
  - holds a blocked task until its input's writer is merged, and refuses one whose input hasn't started;
  - a parent's message reaches a busy sub-agent mid-turn, and the reply goes to the sender;
  - a sub-agent's result ends its parent's wait for another sub-agent early, and arrives mid-turn;
  - tasks sort into steps, including cycles and missing inputs.

## Issues still open

- **Not seen live:**
  - a parent's message to a busy sub-agent;
  - a wait ending early.

  Unit tests cover both. In the live run, the mid-turn result reached geo while it was merging, not waiting.
- **A result can arrive twice.** geo got matrix's report mid-turn, then again from its `wait_for_agent` for matrix. That repeats the report's tokens, a few hundred here.
- **Nothing stops a runaway split.** Each sub-agent costs about 100k input tokens and its own CLI process.
- **Held launches still live in agentd's memory,** so a restart drops them. This was already true before T64.
- **Codex is untested** until HussHuss's Codex is signed in (T46). Codex keeps end-of-turn delivery.
- **One live run,** so the timings are a guide only.
- **Another session's uncommitted work** in this folder (a CLI handoff feature, the `claim_task`, `release_task` and `transfer_task` tools, and tasks T65–T67) is left as it is. It wasn't part of these commits.
