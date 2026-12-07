# Fix: a waiting review shows the worker's latest report

Date: 2026-12-06 · The bug you flagged from T28's open issues

## The bug

With review on, a merge waiting for you kept the report it was asked with. If you resumed the worker and it handed in a new report:
- the queue still showed the old report;
- approving put the old report in the merge commit;
- the lead's new `merge_agent` call only got "already waiting".

## Done

- **A new report replaces the one in the waiting review.**
  - When the worker calls `submit_work` while its merge waits, the review takes the new report.
  - The queue shows it at once, with its diff reloaded.
  - Approving merges with it in the commit message.
  - The worker is told: "Your merge waiting for the user's review now shows this report."
- **A decision on the old report is refused.** The window sends the id of the report you were looking at. If it's no longer the latest, nothing happens, and the queue shows "<name> handed in a new report after you opened this review. It's shown now: review it again." So you can't approve something you haven't seen.
- **"Already waiting" now says the review shows its latest report,** so the lead knows not to ask again.
- **A second bug the real run found: a second review for work already merged.**
  - With review on, a lead asked to merge a writer that was already merged. That writer's folder had been kept because of untracked files (`__pycache__/`).
  - A new review opened with nothing in it, and approving it merged nothing.
  - Now `merge_agent` opens a review only if the branch has commits the caller's branch doesn't. Otherwise it answers "already has everything… there was nothing to merge", as it does with review off.
- **DESIGN** describes the new report replacing the old, and T28's report marks its issue fixed.

## Evidence

| Check | Result |
|---|---|
| `npm test` | 14 files, 130 passed, 5 skipped |
| `npm run typecheck` | clean |
| `daemon.test.ts` | See the list below. |
| **Real Claude Code** | See below. |
| **Real Codex** | See below. |

What the review test in `daemon.test.ts` now checks:

1. While the merge waits, the worker hands in "adder goal, take two".
2. Its reply says the waiting review shows it.
3. The review keeps its id, and its report changes to the new one.
4. The lead's `merge_agent` gets "already waiting… shows its latest report".
5. Approving with the old report's id is refused.
6. Approving with the new one merges, and the merge commit says "Goal: adder goal, take two".
7. Asking to merge again, with the folder kept for an untracked file, gets "nothing to merge". No review opens and no merge is recorded.

The multi-merge test's parallel approvals now send each review's report id.

**Real runs, the same steps on both CLIs**, with the project's review on:

1. The lead started `adder` (add `mul`), which committed and submitted. The lead's `merge_agent` got "waiting for the user's review".
2. I sent `adder` "Also give mul a one-line docstring. Commit it and call submit_work again." It did, and was told the waiting review now shows its report.
3. The waiting review kept its id, and its report changed to the new one.
4. Approving with the old report's id was refused with "adder handed in a new report after you opened this review…".
5. Approving with the new id merged 2 commits. The merge commit's report was the new one, which mentions the docstring.
6. I asked the lead to call `merge_agent` for `adder` once more.

| Step | Claude Code | Codex |
|---|---|---|
| Review's report, before / after | `25e1c878` / `77afac35`, same review `44d96a6c` | `d4874648` / `6ea333da`, same review `7a46e1a1` |
| Old report's approval | refused | refused |
| New report's approval | merged as `a0e20ce`, 2 commits | merged as `2f7f1c5`, 2 commits |
| Merge commit's goal | "…then give mul a one-line docstring. Commit both changes." | "Add mul(a, b) to calc.py with a one-line docstring…" |
| Merging again | "already has everything… nothing to merge" (folder kept for `__pycache__/`) | "already merged or discarded, and its folder removed" |
| Merges recorded | 1 | 1 |

Before the second fix, the Claude Code run had two merge records for `adder`. The lead had asked again right after my approval, and that opened a second, empty review.

## Issues still open

- **What you typed in a review is cleared when a new report comes in.** The feedback box and rejected assumptions reset, since the assumptions may have changed. You'd retype your feedback.
- **The lead isn't told the report changed.** It hears about the new report as usual when the worker's turn ends, but not that its waiting merge now uses it.
- **No screenshot.** The queue's look is unchanged: it shows the new report and, on a refused decision, the existing error notice.
- **Earlier open issues from T28, unchanged:**
  - no alert when a review is waiting (T38, T39);
  - approving into a working writer's branch;
  - each decision costs the lead a turn;
  - diffs over 1 MB;
  - no partial approval.
