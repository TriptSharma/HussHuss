# T58: team messages (C2) and session flow (C3), built

You asked for C2 and C3 in the app without the purple outline. Each session card on the board now has a **Team** button. It opens the team drawer beside the columns, and the drawer's **Flow** tab opens the session's sequence diagram. The selected team stays at full strength and other sessions fade. Nothing is outlined, and there's no purple anywhere.

## Done

- **Team button.** Every session card has one. A banner reads "Showing the team of …, other sessions faded", with **Show all** to clear it.
- **Card snippet.** Each of the team's cards shows its latest message, such as "from bob DIHCRO" or "to tests This repo has calc.py…".
- **Team drawer (C2):**
  - **Header:** the session's title, project and session branch, with tabs **Messages**, **Flow** and **Tasks 3/4**.
  - **Members:** You, the main agent and every sub-agent as a tree. Each shows how many messages it sent and its state in words. A held agent shows as queued.
  - **Filters:** All, You, each pair of agents that talked (such as lead ⇄ mul), and HussHuss, each with a count.
  - **Messages:** each row shows the time (24-hour), from → to, a tag and the words. The tags are your task, task, result, message, asks you, you answered, direct and app note.
  - **Answers join their question.** An answered request reads as one row: "Permission for Bash … — Allowed". While a request is still open, the row has an **Answer it** link.
  - **Composer:** writes to any member. The footer explains that sub-agents talk only to their parent, and that the parent is told when you write to a sub-agent directly.
  - **Tasks tab:** the session's progress bar and task list.
- **Session flow (C3).** A full view with these parts:
  - **Columns** for You and each agent, with a lifeline under each.
  - **Arrows** coloured by kind: blue task, green result, grey message, orange you, dashed held.
  - **App notes** drawn as boxes, and the three messaging rules at the foot.
  - **Header boxes** that open each agent's chat, and **← Board** to go back.
- **Project pills move the drawer.** With a team open, picking a project switches the drawer to that project's newest session. All projects keeps the session you had. You reported this one: before, the drawer stayed on the old session.
- **Session panel links.** The panel's "This session" heading has **Messages** and **Flow** links.
- **Daemon.** A new `team` UI call builds the log from the stored events of every agent in the session, using each agent's latest conversation. It's wired through main, preload and the renderer, and the drawer refreshes every 3 seconds.
- **Clearer error.** Resuming a Claude Code chat whose saved conversation is missing now says "Claude Code has no saved conversation <id>". Before, it showed a bare id.

## Evidence

- `npm test`: 20 files, 165 passed, 5 skipped. Typecheck is clean. The new tests are:
  - `src/agentd/team.test.ts`: every message kind, from stored events.
  - `src/renderer/team.test.ts`: the filters, a card's latest message, the tags, and answers joined to their question.
- **Live check in the dev app,** on Claude Code sessions from earlier tests:
  - **ab session** (lead, with mul, sub, readme and tests): 35 messages read as 24 rows once answers join their questions.

    ![Team drawer](img/t58-team-drawer.png)
  - **relay session:** the chain reads correctly. lead hands bob alice's code word, bob starts carol, carol reports to bob (not to lead), and bob reports to lead.

    ![Relay team](img/t58-team-relay.png)
  - **Flow tab:**

    ![Session flow](img/t58-team-flow.png)
  - **Sending from the drawer:** I sent "Reply with only the word: pong" to the ended ab lead. It resumed, the row appeared right away, and the card's snippet changed to "from You …".

    ![Sent from the drawer](img/t58-team-sent.png)
  - **Project pills:** with ab's team open, relay moved the drawer and banner to relay's newest session, All projects kept it, and ncx moved it to ncx's.
- **Panel links:** the panel's Flow link opened the flow (36 rows), and Messages opened the drawer.
- **Fixed during the check:**
  - The tag style clashed with the task-row style and drew a full-width bar.
  - Times showed AM/PM.
  - Answers took a row of their own.

## Issues still open

- **Codex not checked.** HussHuss's Codex isn't signed in (T46). To fix it, run:
  `CODEX_HOME="$HOME/Library/Application Support/HussHuss/codex" codex login`
- **Relays read as "message".** When lead passes alice's words to bob, it's an ordinary message from lead, so the app can't tell it apart. Only a message relayed by a higher ancestor carries a "From NAME:" prefix the app can read.
- **No live activity line.** The mockup's "now: running tests" isn't shown, because the app doesn't track each agent's current step.
- **Restart needed.** To see this, quit your running HussHuss and start it again (`npx electron .`). The app replaces the older agentd on start, and your agents keep running.
