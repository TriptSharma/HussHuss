# Fix: forks pick their worktree, start from the files at the message, and stay yours

Date: 2026-12-06 · The two bugs you flagged from T30's open issues, and your request that a fork ask which worktree to use

## The bugs

- **Files weren't rewound.** A fork's chat ended at the message you picked, but its files were the original's latest. A forked writer started from the original's last commit; a forked main agent from the session branch as it is now, with later merges.
- **A fork's turns went to the original's parent.** The lead heard about each turn of a forked writer as if it had started it.

## Done

- **Forking asks which worktree to use** when the chat has a branch of its own: a writer, or a main agent with its session branch. "Fork from here" and "Edit and fork" show a card:

  ![Which worktree the fork uses](img/fork-worktree.png)

  - **Same worktree:** the fork works on the original's branch, in its folder, with the files as they are now.
    - Both chats change the same files.
    - Merging or discarding the branch stops both. It can't be merged while either is mid-turn.
    - If the branch is already merged or discarded, "same" is refused and says to use a new worktree.
  - **New worktree:** a branch and folder of the fork's own, with the files as they were when that message finished. That includes changes not yet committed, which stay uncommitted.
  - A chat without a branch (a reader, or a chat outside git) forks as before, with no question.
- **agentd records the files at each message.**
  - For an agent with a worktree, it takes a snapshot of the folder when a turn starts and after each tool call: every file, untracked ones too, but not ignored ones.
  - A snapshot is a git commit on top of the folder's commit. It changes nothing in the folder or its index.
  - Each finished message records the latest snapshot. A fork into a new worktree starts from that commit, then restores the uncommitted files.
  - Snapshots are kept under `refs/husshuss/snapshots/<agent>`. That ref goes when the agent's branch is merged or discarded.
  - When a message has no snapshot (it's from before this change), the fork starts as before, from the original's last commit.
- **A fork is yours.**
  - Its turns aren't sent to the original's parent, which didn't start it.
  - If the parent sends it a message with `send_to_agent`, the reply goes to the parent as usual.
  - A discarded fork isn't announced to that parent either.
  - The parent can still merge the fork's branch if you ask it to.
- **DESIGN §6** describes the choice, the snapshots and who hears from a fork. T30's and T32's reports mark these issues fixed.

## Evidence

| Check | Result |
|---|---|
| `npm test` | 14 files, 137 passed, 5 skipped |
| `npm run typecheck` | clean |
| `worktrees.test.ts` | A snapshot of a folder with a changed file, a new file and a deleted file leaves the folder and its index as they were. A worktree started from it has the same three changes, still uncommitted. A later change isn't in it. Each snapshot keeps the one before from git's garbage collection. |
| `daemon.test.ts`, the fork test | See below. |
| `daemon.test.ts`, new test | See below. |
| **Real Claude Code and Codex** | See below. |

What the fork test (T32's, extended) checks:

1. A writer has its first message. Then a commit and an uncommitted `draft.txt`, then its second message, then another change.
2. Forked at the first message: the commit it started from, with no `draft.txt` and no `mul`.
3. Forked at the second: its `mul` commit, with `draft.txt` uncommitted, and without the later change.
4. A forked main agent starts from the session branch as it was at its message.
5. After the writer is merged, a fork at its first message still gets the commit from then.
6. With its snapshots deleted, the fork falls back to the parent's folder.

What the new test checks:

1. A fork into the same worktree gets the writer's folder and branch, with its uncommitted file.
2. A turn you start in the fork reaches no one but you. A reply to the lead's own `send_to_agent` reaches the lead.
3. Merging the branch stops both: "writer (fork) shared its worktree, so stopped too."
4. Forking into the same worktree is then refused.

**Real runs, the same steps on both CLIs.** A lead started a writer `w`, which added `mul` and committed. Then I sent `w` two messages:

1. "Create a file notes.txt containing the word draft. Do not commit it. Reply with just: two."
2. "Add a function sub(a, b) to calc.py, and commit calc.py and notes.txt. Reply with just: three."

Then I forked `w` at its "two" message, once into each kind of worktree. I asked the new-worktree fork what was in its folder.

| | Claude Code | Codex |
|---|---|---|
| `w` at the end | `mul` and `sub` commits, nothing uncommitted | Same |
| New-worktree fork's commit | `3724b87` "Add mul function", without `sub` | `4130b03` "Add multiplication", without `sub` |
| New-worktree fork's `notes.txt` | "draft", untracked | Same |
| What the fork said | "…`notes.txt` is untracked, not committed" | "`notes.txt` is untracked and uncommitted." |
| Same-worktree fork | `w`'s folder and branch | Same |
| Messages to the lead about either fork | 0 | 0 |

## Issues still open

- **A snapshot can miss a change made in the same instant.** Snapshots are taken just after each tool call, while the model reads the result, which takes a second or more. A change made by you or a script in that gap, or a commit right after a very short turn, can land in the snapshot or miss it. The tests wait for snapshots to finish for this reason.
- **Ignored files aren't in a snapshot.** A new worktree gets them from the setup script, as before.
- **After a merge, the uncommitted files at an old message don't last.** The snapshot ref is removed with the branch, so git may later delete those files. A fork from such a message then gets only that message's commit.
- **Two chats in one worktree can edit the same files at the same time.** Nothing stops it; the card warns about it.
- **The original writer still stays after its fork is merged** (T32).
- **Found while testing, not fixed: `send_to_agent` to an agent mid-turn.** The sender's `wait_for_agent` gets that turn's result, not the reply to its message, because the reply comes in the next turn. This is from T33.
