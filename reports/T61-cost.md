# T61: tokens and time for every message and task

You asked to log the token usage and duration of every message, and then of every task, so the cost of delegating is visible. Every model call is now measured, and the app adds the numbers up per turn, per agent, per task and per session.

## Done

- **Per model call.** Each call the model makes is one `usage` event with:
  - its tokens: input, how much of that was cached, and output;
  - how long it took;
  - its model.
- **Where the numbers come from.**
  - Claude Code: `message_start` and `message_delta` in its stream. A call is timed from when its input was sent (your message, or the last tool result), so the time is the model's, not a permission wait.
  - Codex: its running token totals, one event per change. This is untested until Codex is signed in (T46).
- **Every stored entry has its time**, so the numbers rebuild after a restart.
- **In the chat:** a muted line under each turn, for example "20.5k tokens in · 130 out · 2 calls · 4s". The time is the turn's wall time. Hovering shows cached input, output and model time.
- **In the session panel:**
  - the Agents heading shows the session's total;
  - each agent shows its input tokens, with the detail on hover;
  - each task shows its size, its reason and what it took, for example "size M · parallel · 377.2k tokens in · 35.0k out · 9 calls · 3m 45s".
- **Per task:**
  - a task records when it first went inProgress and when it ended;
  - its tokens are its assignee's calls, sub-agents included;
  - a task the main agent does itself counts only the main agent's calls while the task ran.
- **Task chips** above the composer show the same line on hover.
- **Per team message.** The Messages drawer and the Flow view show who sent each message to whom. Under each one they show what its receiver spent handling it: its model calls from that message until the next one it got. Your answers to a permission request don't start a new count; the work stays with the message that started it.
- **A task the lead does itself** is measured. The lead marks it inProgress, which makes it the lead's, or gives `assignee: "me"`.

![A turn's line and the session's totals](img/t61-turn.png)

### Each model call, behind a flag

**Show Model Calls**, in the chat's ⋯ menu, is off by default. When it's on, each turn's token line opens a table of that turn's model calls. Each row shows:
- the call's input tokens and how many of them were cached;
- how much the conversation grew since the call before;
- its output tokens and time;
- what the model did in it.

It answers "what made this 65k?". Each call re-sends the whole conversation, and the first call is mostly Claude Code's own instructions and tool definitions (about 15.8k for a lead that writes). The writing lead's medium request below took 4 calls of 15.8k–17.0k each, and only about 1.2k of that was the conversation growing.

![The model calls of one turn](img/t61-calls.png)

### Who said what to whom, and what it cost

In the run where two sub-agents had to work together through the lead (from the T62 runs), leaving out permission prompts and answers:

| # | From → to | What | Receiver spent (input, cached, output, calls, time) |
|---|---|---|---|
| 1 | you → lead | you: Use two sub-agents at the same time. One writes shapes.py with Circle and R | 54.6k (45.8k), 1.8k, 3, 8 s |
| 2 | lead → shapes-writer | task: In this Python repo (standard library only, install nothing), create shape | 84.0k (77.2k), 1.9k, 5, 10 s |
| 3 | lead → report-writer | task: In this Python repo (standard library only, install nothing), write report | 34.7k (26.7k), 3.9k, 2, 12 s |
| 4 | report-writer → lead | result: Step 1 is done. I've drafted `report.py` and `test_report.py` against th | 21.3k (20.3k), 86, 1, 2 s |
| 5 | shapes-writer → lead | result: Completion report Goal: Add shapes.py with Circle(radius) and Rect(width | 43.9k (43.0k), 611, 2, 7 s |
| 6 | lead → shapes-writer | message: Follow-up: please add these to shapes.py, with tests in test_shapes.py, | 63.5k (58.4k), 2.6k, 3, 15 s |
| 7 | shapes-writer → lead | result: I added all three to `shapes.py` and committed them as 533da29. `python3 | 70.7k (68.8k), 576, 3, 4 s |
| 8 | lead → report-writer | message: The shapes work is now merged into husshuss/session-f3a54671. It provid | 84.4k (81.1k), 1.4k, 4, 9 s |
| 9 | report-writer → lead | result: Completion report Goal: Write report.py (python3 report.py shapes.json p | 105.4k (102.5k), 1.1k, 4, 13 s |

![The Messages drawer: each message, and what its receiver spent](img/t61-messages.png)

## Evidence

- `npm test`: 21 files, 177 passed, 5 skipped. Typecheck is clean.
- **Tests added:**
  - Claude's protocol, with a recorded stream: input 17,810, of it 9,451 cached, output 5, model claude-haiku-5-5;
  - the transcript adds a turn's calls into one line;
  - agentd: each agent's total, a sub-agent's task, and a task the lead does itself counting only the calls in its window;
  - the store keeps task times;
  - each team message gets what its receiver spent until its next message, and your answers to its requests don't take that over;
  - each model call of a turn is kept with what the model did in it;
  - the chat's More menu toggles Show Model Calls.
- **Live, Claude Code:** "Read README.md and tell me in one line what it says" showed "20.5k tokens in · 130 out · 2 calls · 4s", and the session panel showed the same total.
- **Fixes from the live checks:**
  - **Model time:** the first version timed each call from its first streamed byte, which showed 1 s of model time for a 4 s turn. Calls are now timed from when their input was sent, and model time now matches the turn.
  - **The lead's own task went unmeasured:** it gave `assignee: "main"`, which was refused. `"me"` now works, and so does just starting the task.
  - **A writer's cost showed under your permission answers.** Claude Code asks for a tool before the call that wanted it reports its usage. Answers no longer start a new count.
  - **Flow cut off the cost** along with a long message's text. The cost now stays visible.

## Issues still open

- **Codex** per-call numbers are untested until HussHuss's Codex is signed in (T46).
- **Lead tasks are approximate.** Their numbers depend on the lead marking a task inProgress and then done. Calls outside any task's window count toward the session only.
- **Model time vs wall time.** Model time adds up only the model's calls; wall time also includes tools, commits and waits. The chat line shows wall time, the panel's totals model time.
