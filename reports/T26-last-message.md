# T26 follow-up: the report replaces the last message

Date: 2026-12-06 · Commit: see TASKS.md (T26)

## Done

- **The parent no longer reads the report twice.** When a worker hands in a report and its turn completes, the parent gets only the report. Before, it got the report followed by "Last message: …", which usually repeated the report.
  - This applies to both `wait_for_agent` and the held message the parent gets when its own turn ends.
- **An unfinished turn still says how it ended.** If the turn after the report was interrupted or failed, that line follows the report, for example "Failed: …". The parent needs to know the work may not be finished.
- **Workers are told.**
  - The `submit_work` description now says: "Your parent gets it instead of your last message when your turn ends, so put everything it needs in it."
  - The reply to `submit_work` says the same.
  - Without this, a worker might leave a note for its parent in its last message, and the note would be lost.
- **`submit_work` is the worker's last step.** A writer's instructions now say: "Make it your last step: once you call it, end your turn without changing anything more." The tool description says the same. This replaces "Then end your turn with a short summary", since that summary is no longer passed on. Nothing enforces it yet.
- **DESIGN §7** now says a result is the turn's last message, or its completion report if it submitted one in that turn.

## Evidence

| Check | Result |
|---|---|
| `npm test` | 14 files, 120 passed, 5 skipped |
| `npm run typecheck` | clean |
| `daemon.test.ts` | A worker that submits a report: `wait_for_agent` returns exactly "Completion report / Goal / Approach / Assumptions", with no "Last message" line. |

No real-CLI run. The result is built in one place for every adapter, the same code the unit test runs. No screenshot: nothing in the UI changed.

## Issues still open

- **The last message is gone for the parent.** If a worker writes something useful only in its last message, such as a caveat or a question, the parent won't see it. It stays in the worker's chat for you. The tool description now tells workers to put everything in the report. T47's token runs will show whether agents follow that.
- **No way for the parent to read more.** A parent can't fetch a sub-agent's transcript. If it needs more than the report, it has to ask, and `send_to_agent` comes in T33.
