# T60: permission once per session

You asked to stop approving every tool call: set it once for the session, and have the agent still ask you questions and show you plans. It works that way now.

## Done

- **Two new buttons on every permission card** (in the chat, on the board, and in the session panel):
  - **Allow ‹tool› this session**: that tool, for example Write or Bash, stops asking in this session.
  - **Allow all this session**: no tool asks in this session.
- **Scope:** both cover the whole session: the main chat and its sub-agents, including ones started later. Other permission requests already waiting in the session that are covered get allowed at once.
- **Questions and plans** (ask_user, Claude Code's questions, plan approval) still come to you.
- **A switch in the chat's ⋯ menu:**
  - "Ask Before Tools Run" is unchecked while all tools are allowed. Check it again to be asked for every tool.
  - If only some tools are allowed, the item reads "Ask Before Tools Run, Except Write".
- **You can see it's on:** the title bar says "tools run without asking". Each request answered for you is recorded in the chat as "Allowed for this session".
- **Kept with the session:** the setting is saved in the session's database row, so it survives restarts and resuming the chat.
- **How it works:** agentd answers covered requests the moment they arrive, so the agent doesn't show as waiting and no notification is sent. It works the same for Claude Code and Codex.
- **Card layout:** buttons wrap as whole buttons on narrow board cards.

## Evidence

- `npm test`: 20 files, 168 passed, 5 skipped. Typecheck is clean.
- The daemon test checks four things:
  - allowing a tool answers its open request;
  - the next request for that tool never waits;
  - its answer is recorded as for the session;
  - clearing the list makes it ask again.
- The menu test covers the switch and its "Except" label.
- **Live, Claude Code, chat 1 (all tools allowed):**
  - You clicked **Allow all this session** in the test app while I watched; thanks.
  - From then on, a writer sub-agent's Write and Bash calls and the lead's Read all ran without waiting. My test client was set to never answer, so nothing else could have allowed them.
  - The lead then asked "Red or blue?" and waited until you answered Blue.

  ![All tools allowed, the question still waits](img/t60-allow-all.png)

- **Live, chat 2 (one tool allowed):**
  - I clicked **Allow Write this session**. That session now lists only Write, and the request was answered "for this session".
  - The sub-agent's next Bash call still asked, as it should.

  ![Permission card with the session buttons](img/t60-card.png)

## Issues still open

- **Codex untested.** Its CLI isn't signed in for HussHuss (T46). The daemon answers its requests the same way as Claude Code's, but I haven't run it.
- **Bash is all or nothing.** "Allow Bash this session" allows every shell command, not just one command prefix as Claude Code's own "don't ask again" does. Say if you want it narrower.
