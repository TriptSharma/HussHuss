# Test: a parent merging several worktrees

Date: 2026-12-06 · Asked for during T30; no task of its own

## Done

- **What was already tested:** two writers edit the same line. The first merges. The second conflicts and is sent back. It resolves the conflict, and its second merge goes through.
- **A new test in `daemon.test.ts`** covers these cases:
  - **Three writers merged at the same moment.** All three branched from the same commit, and their `merge_agent` calls came in together. Each waited for the one before and merged cleanly. The session branch has all three files and three merge commits, each with its own report. Every worktree and branch was removed.
  - **Nested merges.** A writer merged its own two sub-agents at the same moment, and its branch got both. The session branch didn't have them until the lead merged that writer. That merge brought in 5 commits, and the writer's and both sub-agents' folders were removed.
  - **Review on.** Two merges waited for review. Approving both at once merged both.
- **A run with a real Claude Code lead.** I asked it to start three writers at once: `mul` at the end of `calc.py`, `sub` at the end of `calc.py`, and a `README.md`. Then it was to merge all three.
- **No code changes were needed.** agentd already runs every git change in a repository one at a time: merges, new worktrees and removals. That's why calls made at the same moment are safe.

## Evidence

| Check | Result |
|---|---|
| New test, run 8 times | passed 8 of 8 |
| `npm test` | 14 files, 128 passed, 5 skipped |
| `npm run typecheck` | clean |

What the real Claude Code lead did:

1. It started the three writers in parallel. Each branched from `init`, worked, committed and called `submit_work`.
2. It waited for each in turn, then called `merge_agent` for `add-mul` and `readme` **in the same message, so at the same moment**. Both merged: `6f8d615` and `d7a9c73`.
3. Its `merge_agent` for `add-sub` conflicted in `calc.py`, because `mul` and `sub` were both added after `add`. The lead's folder was left unchanged. `add-sub` got "Run git merge husshuss/session-… in your folder, resolve the conflicts, commit, and call submit_work again." The lead was told to wait for it.
4. `add-sub` ran `git merge`, kept both functions (add, mul, sub), and ran them as a check (`5 6 2`). Then it committed and resubmitted.
5. The lead waited, called `merge_agent` again, and it merged 2 commits as `3be1e07`.
6. The lead's summary reported each merge correctly and pointed out:
   - the README's example only calls `add`, because the README writer couldn't see the others' work;
   - two writer folders were kept because of `__pycache__/`.

**Real Codex, same request (added later):** the Codex lead merged one at a time.
- `Multiply` merged as `504f83f` and `README` as `b379227`.
- `Subtract` conflicted, was sent back, merged the session branch into its own, kept both functions, and resubmitted. It merged as `02f0795`.
- All three folders and branches were removed, since Codex ran Python with `-B` and left no `__pycache__/`.

**Nested writers, real Codex and Claude Code (added later):**
- In both, the writer `calc-dev` committed `mul`, started two writers of its own, and merged both into its branch. Claude Code's `calc-dev` merged the two in the same message; Codex's merged them one after another.
- The lead then merged `calc-dev`: 6 commits with Codex, 5 with Claude Code. Both session branches ended with `mul`, docstrings and `test_calc.py`.

The Claude Code session branch after the first run:

```
*   3be1e07 HussHuss: merge add-sub
|\
| *   868d7e5 Merge husshuss/session-…: keep both mul and sub
| |\
| |/
|/|
* |   d7a9c73 HussHuss: merge readme
|\ \
* | |   6f8d615 HussHuss: merge add-mul
...
* 81a1285 init
```

`calc.py` held `add`, `mul` and `sub`, and the folder had no uncommitted changes.

## Issues found

- **Python writers' folders are always kept when the project doesn't ignore `__pycache__/`.** Both writers that ran their code left `__pycache__/`, so their worktrees weren't removed. They stay until you use Discard branch. This is by design (T29 never deletes files git doesn't have), but it'll be common in projects without a `.gitignore`. A possible fix: treat files that only Python or the build creates as safe to delete. Not done.
- **Parallel writers can't see each other's work.** The README was written before `mul` and `sub` were merged, so its example is incomplete. git can't catch that; only the lead can, by asking for a follow-up after merging. **T55 (M7)** now covers this: the lead plans the order, `spawn_agent` can wait for other agents' merges, and siblings hear about merges that affect them.
- **Resolving a conflict needs the writer's permission prompts.** In the real app, `add-sub`'s `git merge` and its file edit each ask you for permission. My test script allowed them automatically.
