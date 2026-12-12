# T58 follow-up: the chat sidebar now matches option A

You pointed out that the left pane in a chat didn't look like the mockup, and it didn't. The mockup (Main.dc.html on the design canvas) has New chat first, a search box, Needs you and Review rows, project names in capitals, and status as words plus a dot on each row. The app had a "← Board" button with bare counts, plain inputs, lowercase project names and the status word on the right.

## Done

- **New chat** comes first, with a + icon.
- **Search** is a box with a search icon and its shortcut, ⌘F. The mockup showed ⌘K, but ⌘K is Go to Chat in the app.
- **Views:**
  - **All agents** opens the board. The mockup was drawn before the board became home, so this row is new.
  - **Needs you** has an orange dot and an orange count, and opens the board.
  - **Review** has a grey dot and a count, and opens the review queue.
- **Project names** are small, in capitals and letter-spaced, as in the mockup.
- **Chat rows:**
  - The first line is the title, bold when selected, with a status dot on the right: blue working, orange needs you, red failed, grey otherwise.
  - The second line reads like "Claude Code · 3 agents · needs you".
- **Look:** the sidebar is 250px wide with a faint background, like the mockup's panel.
- **Clean-up:** the old "← Board" button and its badge styles are removed. DESIGN.md's layout row is updated.

## Evidence

- `npm test`: 20 files, 168 passed, 5 skipped. Typecheck is clean.
- In the dev app:

  ![Chat sidebar](img/t58-sidebar.png)

## Issues still open

- **No times on rows.** The mockup's "ended 2h ago" and "working · 4m" need start and end times per chat, which the app doesn't keep yet. Rows show the state without a time.
