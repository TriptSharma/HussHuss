# T59: agents read your message mid-turn and decide what it needs

You asked whether sub-agents can read your message mid-turn. Then you asked that whichever agent gets it decide what to do: the lead chooses between steering its work and starting a new sub-agent, and a sub-agent chooses between steering its own task and starting a sub-agent. Claude Code agents now do this. Codex agents still wait for the turn to end (see open issues).

## Done

- **Sent straight away.** A message you send to a busy Claude Code agent goes to the CLI at once instead of waiting in HussHuss's queue. Claude Code reads it at the agent's next tool call. In the chat, your message appears where you sent it, between the agent's steps.
- **The agent decides.** Your message comes with a note worded for the agent's role:
  - **Main agent:** "If it changes the work in progress, adjust your plan or tell the sub-agents it affects with send_to_agent. If it's a separate task, start a new sub-agent for it with spawn_agent. Then carry on."
  - **Sub-agent:** "If it changes or adds to your task, take it into account now. If it's separate work, start a sub-agent of your own for it with spawn_agent, then carry on with your task."
- **The parent is told.** A sub-agent's result reaches its parent as "While reader worked, the user also wrote to it:", with your words quoted, then the reply.
- **A message that arrives late.** If your message lands after the agent's last tool call, Claude Code reads it in a turn of its own once the current one ends. The runner now takes a turn the CLI starts by itself as a proper turn. The parent hears about it as a message you sent directly.
- **Unchanged cases.**
  - An agent waiting on your answer reads your message once you answer.
  - Codex agents still get the message when their turn ends, shown as queued in the meantime.
  - Messages from the parent still wait for the turn to end, as before.

## Evidence

- **Checking Claude Code first** (version 2.1.331, run directly):
  - **Message during tool calls:** Claude Code's transcript logs it as `absorbed_mid_turn`. The model sees it as "The user sent a new message while you were working", in the same turn, which still ends with a single result.
  - **Message during a reply with no tool calls:** Claude Code finishes that turn, then runs a second turn for the message, starting with a fresh `init` line.
- `npm test`: 20 files, 168 passed, 5 skipped. Typecheck is clean. Three new runner tests cover:
  - a message sent mid-turn with its note;
  - a turn the CLI starts on its own;
  - a CLI that can't read input mid-turn, whose messages still queue.
- **Live check in the dev app,** with a lead and a reader sub-agent that reads 15 files one at a time:
  - **Related message to the sub-agent:** I sent "Also give the words in UPPERCASE" after its second read. It kept reading and folded the request in, replying "APPLE, BRONZE, CEDAR, …". The lead got "While reader worked, the user also wrote to it: > Also give the words in UPPERCASE".
  - **Separate job to the sub-agent:** I sent "Separately, as its own job: find which file holds the longest word". The reader started its own sub-agent, longest-word, carried on with its reads, then added longest-word's answer (glacier and lantern tie at 7 letters).
  - **Separate job to the lead:** I sent "Separately, as its own job: count the vowels in each of the 15 words" while the lead was waiting on the reader. Once its wait ended, it started a new sub-agent, vowels.

  ![The reader starts a sub-agent for your separate job, mid-turn](img/t58-steer-spawn.png)

## Issues still open

- **Codex can't be checked yet.** Its protocol has `turn/steer`, which adds input to the running turn and fails if that turn has ended. I haven't built it in, because HussHuss's Codex isn't signed in (T46), so I can't test it. Until then, Codex agents keep the queue. To fix it, run: `CODEX_HOME="$HOME/Library/Application Support/HussHuss/codex" codex login`
- **Waiting agents read late.** An agent blocked on a long tool call, such as `wait_for_agent` or a slow command, reads your message only when that call returns.
- **One minor wrong attribution.** In rare timing, a parent's message sent right as a turn ends can be counted as the turn for your late message. The events stay in order, but the parent's note may name the wrong message.
- **The agents' judgment.** Folding in versus starting a sub-agent is the agent's call. In the test both choices were sensible, but a model may sometimes do a small separate job itself.
