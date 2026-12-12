# T58: the agent board, built

The agent board (option C) is now the app's home, with the fixes shared by every option. The team messages part (C2's drawer, C3's flow) is held back for our discussion.

## Done

- **Board as home.** Every agent sits in one of four columns: Needs you, Working, Ready to merge, and Your turn and done.
  - Questions, permission requests and plans are answered on their cards.
  - A merge card's Review button opens that merge's review.
  - Clicking anywhere else on a card opens its chat.
  - Project filters and a filter box sit at the top.
  - Finished sub-agents stay off the board, and the session's card counts them ("3 sub-agents · 1 working").
  - The board replaces the bottom status bar and the separate Needs you inbox.
- **Chat sidebar.** It starts with "← Board", plus the Needs you and Review counts. Chats are grouped by project, each with its status in words ("Working", "Your turn", "Ended").
- **Chat names.** A main chat is named from the first line of your first message. agentd stores the name, so it survives a restart. Search and the ⌘K switcher use it too.
- **Plain-words steps.** Tool calls read as steps: "Ran npm test", "Edited calc.py", "Started writer mul", "Messaged sub", "Waited for mul", "Added a task".
  - This works for Claude Code's and Codex's tool names.
  - The raw input and the tool name are still there when you open a step.
- **Events and senders.** HussHuss's notes ("Sub-agent mid finished", merge notes) show as one line you can open, not as bubbles on your side. In a sub-agent's chat, its parent's messages say "From lead".

## Evidence

- `npm test`: 18 files, 157 passed, 5 skipped.
  - New tests cover the board columns, status words, project grouping and plain-words steps for both CLIs.
  - A daemon test checks that a chat's name appears live and is still there after a restart.
- Typecheck is clean. Commit `9c77c59`.
- **Live run on Claude Code** in the dev app:
  - A lead with writers mul, sub and tests showed two permission requests and the lead's question on the board.
  - I allowed both from their cards, then picked pytest on the question card. The lead got "The user answered: pytest".
  - The session finished in "Your turn", with all 3 tasks done.

  ![Needs you](img/t58-board-needs-you.png)
  ![Board home](img/t58-board-home.png)
- **Sub-agent chat:** "From lead", plain steps, status in words. ![Chat steps](img/t58-chat-steps.png)
- **An event line** in an older Codex chat, opened. Its Codex steps read "Started writer mid" and "Waited for mid". ![Event](img/t58-chat-event.png)

## Issues still open

- **Team messages (C2/C3)** are not built: you asked to discuss them first.
- **Codex live run.** Codex still can't start a chat: HussHuss's Codex isn't signed in (T46). The board shows Codex chats and Codex steps from earlier transcripts correctly.
- **An old open issue shows on the board:** review tabs still lack the session name, so two merges both read "neg".
- **Your running app has the old UI.** It and its agentd need a restart to pick this up. After that, every chat, old ones included, is named from its first message.
