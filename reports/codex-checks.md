# Codex checks for the Claude-only tests

Date: 2026-12-06

You asked me to always test on both Codex and Claude Code. These checks had only been run on Claude Code: T14, T25, T29, T53, and the multi-merge test. Each ran with real Codex on a test agentd. The one case neither CLI had run, nested writers, ran on both. Each task's report now has a Codex row.

## Results

| Check | Claude Code (before) | Codex (now) |
|---|---|---|
| **T53: a writer commits before it delegates** | Committed `a4c8e57`, then started its writer | `calc-dev` committed `999fa58` first, with nothing in its task about committing. Both of its writers' spawn results named `999fa58`. |
| **Nested writers** (new for both) | `calc-dev` committed `0a6b505` and started two writers. It merged both in the same message. Then the lead merged it, 5 commits. | Same, except it merged the two one after another. The lead merged it, 6 commits. |
| **Several merges into one branch, with a conflict** | `add-mul` and `readme` merged at the same moment. `add-sub` conflicted, resolved it, and merged. | `Multiply` and `README` merged, one after another. `Subtract` conflicted, resolved it, and merged as `02f0795`. |
| **T29: cleanup after a merge** | Folders with `__pycache__/` were kept; the rest were removed | All folders and branches removed. Codex ran Python with `-B`, so there was no `__pycache__/`. |
| **T29: no git, one writer at a time** | Second writer refused; the lead waited, then started it | Same: refused with "only one works there at a time". The lead waited, then started `mul`. `calc.py` has both functions. |
| **T29: discard** | Preview showed `{"commits":1,"files":[]}`; the lead acknowledged | Preview showed 1 commit and 2 files. Folder and branch gone. The lead answered "`add-neg` has ended, and its discarded changes were never merged." |
| **T25: setup script** | `.env` copied into the writer's worktree | The script's `.env` and `.setup-ran` were in the Codex writer's worktree before it started, and `.env` held the value the script wrote. |
| **T14: typing into the terminal** | Through the window | Through agentd's terminal calls, the same ones the view makes: typed text reached Codex, the transcript showed it as your message, and Codex replied "PONG". |

The Codex writers asked for permission several times, for example to run `git diff`. My test script allowed each one through the same call the app's permission card makes.

## Issues found

- **Files the setup script creates keep a merged writer's folder.** This happens when the project doesn't ignore them in git.
  - The script here wrote `.env` and `.setup-ran`, and git doesn't ignore them in this test repo.
  - So, by T29's rule, that writer's folder would be kept after a merge instead of removed.
  - The Discard card also lists them as "would be lost", though the script recreates them.
  - Most real projects ignore `.env`, but any file a setup script makes and git doesn't ignore has the same effect.
  - A fix: record the files the setup script made in a new worktree, and don't count them as the writer's work. Not done.
- **Codex wouldn't print `.env`.** Asked to include `cat .env .setup-ran` in its report, it checked that both files exist and said it left the contents out because `.env` could hold secrets. That's the CLI's caution, not a bug.
- **Codex's `calc-dev` committed `mul` twice at first.** Its append ran twice, so the commit its writers started from had two identical `mul` definitions. It noticed and removed the duplicate after merging. The app wasn't involved.
- **Still only seen in the browser pane:** the window screens from T12a–T14, T28, T29 and T30 with Codex. I can't screenshot the test window without closing yours. The Codex events those screens draw (permission cards, streaming, the terminal) are covered by the real Codex contract suite and the runs above.
