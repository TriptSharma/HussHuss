# T68: more than one chat in a project

You asked to open new chats in a project that already has one. agentd and the store already allowed it, and each launch already got its own `husshuss/session-<id>` branch and worktree. What held it back was the app: New chat always opened the folder picker, and nothing started another chat in a project you were already in. Now there is a button for that, and a test proves the chats stay apart.

## Done

- **The limit.** There was no per-project limit in the code:
  - agentd's `launch` gives every main agent a new id, and `startSession` turns that id into the branch `husshuss/session-<first 8 hex>` and its worktree. Worktree creation is serialized per repo, so chats started at the same moment don't collide.
  - The store adds a `session` row per chat under a shared `project` row.
  - The board, sidebar and session panel list every main chat.
  - Your own database already has projects with 2 and 3 sessions, all from the folder picker.

  The one-chat feel came from the New chat flow alone: it always asked for a folder.
- **New chat in a project**, without the folder picker:
  - **Sidebar:** each project heading has a **+** ("New chat in proj").
  - **Board:** picking a project's filter adds a **New chat in proj** button next to New chat.
  - Both ask which CLI when more than one is installed, like New chat, and open the new chat.
- **No questions for that folder.** The first chat in a project already answered them: Set up git, or Continue without git. A git project gives each new chat its own session branch. A folder without git shares itself between chats, as before.
- **Checked where it comes in.** The window process only starts a chat in a folder that is already some chat's project. Any other path is refused with "Unknown project", so the renderer can't start agents in arbitrary folders.
- **Docs:** DESIGN.md's Layout row names the + and the board button.

![Three chats in proj, each waiting for its own permission](img/t68-sidebar.png)

## Evidence

| Check | Result |
|---|---|
| `npm run typecheck` | clean |
| `npm test` | 21 files, 182 passed, 5 skipped |
| New test: `agentd › runs several chats in one project, each on its own session branch, and merging one leaves the others alone (T68)` | Three chats launched at once in one repo get three branches and three worktrees, each checked out on its own branch. Each answers only its own message. A file in each worktree stays there. Merging chat 1 brings only its file to your checkout, and the other two stay at the first commit with only their own file. Merging chat 2 then adds its file next to chat 1's. Chat 3 stays untouched, and chat 1 keeps answering after its merge. |
| **Real Claude Code, in the app** | See below. |
| **Real Codex** | Not run. The test agentd refused: "Codex isn't signed in for HussHuss" (T46). The failed launch left no branch behind. |

**How I checked.** I built this branch and ran a copy of the app with its own home folder, so your running app and its agentd (pid 87424) weren't touched. Its agentd was a copy of this build's agentd on its own tmux socket, `husshuss-mc-test`, so your tmux server wasn't touched either. I killed that socket's server when I was done. The test project `proj` had `calc.py` and a README in one commit. I drove the window over the DevTools protocol.

1. **First chat**, started through agentd's UI socket, the same call the folder picker makes: `husshuss/session-8f01e22c`.
2. **Second chat**, from a click on the sidebar's **+** under PROJ. No folder picker. It opened on `husshuss/session-79c2df18`.
3. **Third chat**, from the board: I picked the proj filter and clicked **New chat in proj**. It opened on `husshuss/session-a167be89`.

   ![The board filtered to proj, with New chat in proj](img/t68-board.png)
4. **All three at once.** I sent each chat a different job:
   - A: add `sub` to `calc.py`;
   - B: create `NOTES.md`;
   - C: create `todo.txt`.

   All three showed in Needs you on the board, and I allowed each one from its card. Then each worktree held only its own change, still at the commit `first`:

   | Chat | Worktree status |
   |---|---|
   | A `session-8f01e22c` | ` M calc.py` |
   | B `session-79c2df18` | `?? NOTES.md` |
   | C `session-a167be89` | `?? todo.txt` |

   Your checkout was still clean.

   ![Three permission cards on the board](img/t68-needs-you.png)
5. **Merging B** with Merge session branch in its session panel said: "Merged 1 commit from husshuss/session-79c2df18 into main. Uncommitted work in the session was committed first, with these new files: NOTES.md". Afterwards:
   - your checkout had `NOTES.md`, and `calc.py` didn't have `sub`;
   - A and C were unchanged.
6. **A after B's merge.** I asked A to add `mul` too. It did, after one more permission, and its merge said "Merged 1 commit from husshuss/session-8f01e22c into main.". Afterwards:
   - your checkout's `calc.py` has `add`, `sub` and `mul`, next to B's `NOTES.md`;
   - C was still at `first` with only `?? todo.txt`.

   ![Chat A merged, with three chats in the sidebar](img/t68-merged.png)

## Issues still open

- **Codex is untested** (T46): HussHuss's Codex isn't signed in. The new code doesn't depend on the CLI, but it hasn't run on Codex. To sign in: `CODEX_HOME="$HOME/Library/Application Support/HussHuss/codex" codex login`.
- **The CLI menu was bypassed in the real run.** With Claude Code, Codex and the fake agent all offered, + opens a native menu that my DevTools driver can't click. So the second run's agentd offered only Claude Code, and + went straight to it. For the chat A follow-up message I called `window.husshuss.send`, the call the composer makes.
- **Chats in one project look alike until their first message.** Each is named after its folder ("proj") until you write to it. That isn't new, but with several chats it matters more.
- **The sidebar groups projects by folder name.** Two different folders with the same name share a heading, and + uses the first chat's folder. This isn't new either.
- **The board's Needs you column overflows its half.** With three cards in a short window, it runs into the Ready to merge heading below (visible in the Needs you picture). This is layout from before this task.
- **T67 is still open.** It asks for this plus research in two topics at once, restart and resume, and closing one chat without touching the other. The existing session-branch test restarts agentd with two main chats in one repo and finds both, but nothing checks that each resumes on its own.
