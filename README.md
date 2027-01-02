# HussHuss

A Mac app for working with Claude Code, Codex and Antigravity agents. You chat with one main agent. It does small work itself and gives bigger pieces to sub-agents, which run in parallel, each in its own git worktree and branch. You see every agent's chat, the task list and their questions in one window. You answer their permission requests and review what they merge.

Every agent runs inside tmux, so it keeps working when you close the window, and you can attach to any agent from a terminal. Your checkout doesn't change until you merge a session's branch.

Every agent that writes code gets the [Ponytail](https://github.com/DietrichGebert/ponytail) ruleset (MIT) added to its CLI's instructions. Ponytail asks for the smallest complete change: reuse what the project already has, add no code nobody asked for, and still finish the tests and callers the change touches.

For how it works inside, see [DESIGN.md](DESIGN.md).

**Requirements:**
- a Mac with Apple Silicon, on macOS 13 or later;
- at least one of [Claude Code](https://code.claude.com/docs/en/setup) or [Codex](https://github.com/openai/codex), signed in, or [Antigravity](https://antigravity.google/docs/cli/install) (`agy`) with a [Gemini API key](https://aistudio.google.com/apikey);
- git, from Apple's Command Line Tools.

The setup screen offers to install whichever of these are missing. HussHuss brings its own tmux.

## Install

In Terminal:

```bash
curl -fsSL https://github.com/TriptSharma/HussHuss/releases/latest/download/install.sh | bash
```

What the script does:
- downloads the latest release;
- checks its SHA-256;
- installs `HussHuss.app` into `/Applications`, or into `~/Applications` if you can't write to `/Applications`.

It never uses `sudo`. Read it first if you like: every step is listed at the top of [install.sh](install.sh). Options:
- `bash -s -- 0.2.0` installs a given version;
- `--dry-run` downloads and checks, and changes nothing;
- `--force` reinstalls the same version.

### Or download it yourself

Each [release](https://github.com/TriptSharma/HussHuss/releases) has a `.dmg` and a `.zip`. HussHuss isn't signed with an Apple Developer ID or notarized, so the first time you open a copy downloaded with a browser, macOS stops it. That doesn't happen with `install.sh`: macOS only asks about files a browser downloads, and the script uses curl. To open it anyway:

1. Drag HussHuss to Applications, and open it. macOS says it can't check it for malware. Click **Done**.
2. Open **System Settings › Privacy & Security**, scroll down to the message about HussHuss, and click **Open Anyway**. Confirm with your password or Touch ID.

Or, in Terminal: `xattr -dr com.apple.quarantine /Applications/HussHuss.app`. Either way, macOS asks only once.

## First run

HussHuss opens a setup screen with one line each for:
- tmux;
- git;
- Claude Code, and whether it's signed in;
- Codex, and whether it's signed in;
- Antigravity (`agy`), and whether a Gemini API key is stored.

Each line that fails has a fix:
- **Install** or **Sign in** runs the official command in a terminal inside the app, only when you click;
- **Copy** copies the command to run it yourself;
- **Choose path…** points HussHuss at a copy it didn't find;
- **Enter Gemini API key…** stores the key Antigravity agents use.

Click **Check again** once the fix is done. You need one CLI that works, not all three. **Start** opens the app. **HussHuss › Setup…** brings the screen back.

**Codex has its own sign-in for HussHuss.** HussHuss's Codex agents keep their sessions apart from yours, in `~/Library/Application Support/HussHuss/codex`. So sign in once for HussHuss with the setup screen's **Sign in**, even if Codex is already signed in in your terminal.

**Antigravity agents use a Gemini API key, not your Google login.** Google doesn't allow a personal Google login to drive Antigravity from an app like HussHuss, so paste a key from [Google AI Studio](https://aistudio.google.com/apikey) with **Enter Gemini API key…**. HussHuss keeps it in `~/Library/Application Support/HussHuss/agy`, readable only by you, and its Antigravity agents keep their settings and chats there too, apart from your own `~/.gemini`. A free key works but allows only about 20 requests per model a day, and one turn uses several; a key with billing doesn't have that limit, and Google doesn't use its prompts for training.

Then click **New chat**, pick a project folder (a git repository), and say what you want done.

**To use GitHub,** ask the main agent to push, open a pull request or merge one. You approve each on a card, and agents never get your login. The project's `origin` must be on github.com. Pushing uses your git login; pull requests need the [GitHub CLI](https://cli.github.com): `brew install gh`, then `gh auth login`. Hooks don't run on these pushes, and Git LFS files aren't uploaded.

## Updates

HussHuss checks for a new version of itself, and of Claude Code, Codex and Antigravity, when it starts, every 12 hours, and from **HussHuss › Check for Updates…**. An update shows at the foot of the sidebar; a CLI's update also shows on its line in **Setup…**.

For each CLI, HussHuss reads the latest version from where it was installed from: Homebrew's API for a Homebrew install, and the npm registry for an npm install or the Claude Code and Codex installers. **Update** runs that install's own command in a terminal inside HussHuss: `brew upgrade [--cask] …`, `npm install -g …@latest`, `claude update` or `codex update`. When you hide the terminal, HussHuss checks the versions again.

Antigravity installed with its own script updates itself, and publishes no version to compare with, so HussHuss checks it only when it came from Homebrew. A check that can't reach the network fails silently.

## Troubleshooting

**Run the check from a terminal.** It shows the same checklist as the setup screen, and also checks the app's location, its signature and the quarantine flag:

```bash
/Applications/HussHuss.app/Contents/Resources/doctor.sh
```

`--json` prints it for a bug report.

| What you see | What to do |
|---|---|
| "HussHuss is damaged and can't be opened" | The download or copy broke the app's signature. Reinstall: `curl -fsSL …/install.sh \| bash -s -- --force`. |
| macOS asks before every launch, or the app runs from a strange read-only path | It's still quarantined, or running from Downloads. Move it to Applications and follow the steps under [Or download it yourself](#or-download-it-yourself). The setup screen offers to move it. |
| A CLI shows as missing but works in your terminal | HussHuss looks in your login shell's PATH, then in the usual install folders (Homebrew, `~/.local/bin`, npm, nvm, Volta, fnm, Bun). If yours is elsewhere, use **Choose path…** on its line. |
| Codex agents say Codex isn't signed in for HussHuss | Sign in from the setup screen. See [First run](#first-run). |
| An Antigravity agent's turn fails with "agent executor error: … 429" or "402" | The Gemini API key's quota or credits ran out. Wait for the daily quota to reset, pick another model, or use a key with billing. |
| An Antigravity agent's turn hangs | Google's model is overloaded (503), and agy retries without saying so. Its log is in `~/Library/Application Support/HussHuss/agy/logs/`. Stop the turn and try another model. |
| A git line asks for the Command Line Tools | Click **Install**, or run `xcode-select --install`, and wait for Apple's installer to finish. |
| The window says agentd didn't start | Look in `~/Library/Application Support/HussHuss/agentd.log`, then quit and reopen HussHuss. |

**Your data** is in `~/Library/Application Support/HussHuss`: chats, settings, worktrees, the app's Codex sign-in and its Gemini API key.

**Agents keep running after you quit the window.** To stop all of them before you remove the app:

```bash
/Applications/HussHuss.app/Contents/Resources/bin/tmux -L husshuss kill-server
```

## Develop

You need Node 24 or 26+, npm 11+, Homebrew's tmux, and the Command Line Tools.

1. Install the dependencies: `npm ci`.
2. Run the developer check: `npm run setup`. It checks the build tools, then runs the user check on the development build.
3. Run the app: `npm run dev`.

| Command | What it does |
|---|---|
| `npm test` | Runs the tests. |
| `npm run typecheck` | Runs the type checker. |
| `npm run package` | Builds the app, its zip and its DMG. |

The tests drive agentd with a scripted fake agent (`src/core/agent/fake.ts`), so they need no CLI or network. The app itself only offers the real CLIs.

| Where | What |
|---|---|
| `src/main`, `src/preload`, `src/renderer` | The Electron app: window, menus, updater, and the React UI. |
| `src/agentd` | The background daemon that runs agents, worktrees, tasks and merges. |
| `src/core` | Shared code: the CLI adapters, tmux, tool discovery, the update checks. |
| `src/runner`, `src/mcp` | What runs in each tmux window, and the MCP server agents call. |
| `scripts`, `config` | Setup, doctor, tmux build and packaging scripts; the tmux config. |

Roadmap: [TASKS.md](TASKS.md). How to release: [docs/RELEASING.md](docs/RELEASING.md). Plans for Linux and Windows: [docs/PLATFORMS.md](docs/PLATFORMS.md).
