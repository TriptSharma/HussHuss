# Platforms: macOS distribution, and the road to Linux and Windows

**Status:** plan (P1), 2026-12-15. Docs only: nothing here is built yet.
**Decided by you:** ship unsigned through GitHub Releases, ship tmux inside the app, Apple Silicon only for now, and support Linux and Windows later.
**Purpose:** list everything in today's code that assumes macOS. Say what Linux and Windows need. Flag the choices in I1–I5 that should be platform-neutral now, so later ports don't mean rewrites.

Facts about third-party tools carry a source (§7). Anything I couldn't confirm is marked **Unverified** or **Check**.

---

## 1. Summary of recommendations

1. **Put the platform-specific parts behind four small modules now**, while it's cheap. Everything else is already portable TypeScript.
   - `paths` (where data, sockets and worktrees live)
   - `ipc-address` (Unix socket path or Windows named pipe)
   - `tools` (finding tmux, git, claude and codex: I1)
   - `bundled` (finding binaries shipped inside the app: I3)
2. **Treat the tmux layer as an interface, `SessionHost`.** Today that's `TmuxServer`, `TmuxControlClient` and `PaneView`. tmux stays the only implementation on macOS and Linux. A Windows ConPTY host can come later behind the same interface.
3. **macOS install:** `curl -fsSL …/install.sh | bash` is the main path, because curl doesn't add the quarantine attribute. The DMG is the second path, with written Gatekeeper steps. Skip a Homebrew cask until there's a Developer ID.
4. **In-app updater without Squirrel.Mac:**
   - Download with Node's own networking, not Chromium's download manager.
   - Check the SHA-256, unpack with `ditto`, swap the bundle and relaunch.
   - Keep the old bundle until no runner still runs from it.
5. **Linux (L1):** tmux works unchanged. Ship a static musl tmux, use XDG folders, and run agentd as a systemd user service with `KillMode=process`. Ship a tarball and a `.deb` first. AppImage needs extra work (§4.1).
6. **Windows (W1):** ship in two phases.
   - **First, WSL2:** agentd, tmux and the CLIs run in WSL2, and the window runs on Windows. It reuses the Linux port almost entirely.
   - **Later, natively,** with a ConPTY `SessionHost`, if users ask for it. Both CLIs now run natively on Windows (§5.2), so native is where this ends up.

---

## 2. macOS-specific assumptions in today's code

Line numbers are from commit `0bd629e`. "Linux" and "Windows" say what breaks there.

### 2.1 Paths and data folders

| Where | Assumption | Linux | Windows |
|---|---|---|---|
| `src/core/paths.ts:6` | `supportDir = ~/Library/Application Support/HussHuss`. agentd, the store, sockets, the log and worktrees all derive from it. | Use XDG: data in `$XDG_DATA_HOME/husshuss` (default `~/.local/share/husshuss`), sockets in `$XDG_RUNTIME_DIR/husshuss`. | `%LOCALAPPDATA%\HussHuss`, because worktrees are big and must not roam. |
| `src/agentd/main.ts:26,27,29,45` | `husshuss.db`, `control.sock`, `runner.sock` and `worktrees/` all sit next to the UI socket (`dirname(socket)`). | Sockets belong in the runtime dir, but the db and worktrees must not go there: it's a tmpfs, wiped at logout. **This coupling has to be split.** | Same split: pipes aren't files at all. |
| `src/main/agents.ts:101–102` | `agentd.log` in `supportDir()`. | `$XDG_STATE_HOME/husshuss` (default `~/.local/state`). | `%LOCALAPPDATA%\HussHuss\logs`. |
| `src/main/agents.ts:17`, `src/agentd/main.ts:20` | `tmux.conf` comes from `process.resourcesPath` when packaged, from `config/` in development. | Same layout under `resources/`. Fine. | Same. |
| `src/core/agent/claude/adapter.ts:40,118` | `~/.claude/**`, `~/*.md` and `~/.claude/projects` through `homedir()`. | Same on Linux, according to Claude Code's docs (§7 [C1]). | `%USERPROFILE%\.claude` natively [C1]. Inside WSL it's the Linux home: two separate logins and configs. |
| DESIGN.md §5, §7 | Documents the `~/Library/…` paths. | Update when L1 lands. | |

**Recommendation (now):** `paths.ts` exports `dataDir()`, `stateDir()`, `runtimeDir()` and `worktreesDir()`, switched on `process.platform`. macOS keeps today's paths, so existing installs don't move. agentd takes each path from `paths.ts` instead of deriving it from `dirname(socket)`. This is a small change. Linux and Windows then only add cases.

### 2.2 Unix sockets, file modes and socket paths

| Where | Assumption |
|---|---|
| `src/core/paths.ts:7`, `src/agentd/main.ts:23,27,29` | Three Unix domain sockets: `ui.sock`, `control.sock` and `runner.sock`. |
| `src/agentd/main.ts:25`, `src/agentd/daemon.ts:446` | The folder is created with mode `0700`. |
| `src/agentd/daemon.ts:456`, `src/core/agent/runner-link.ts:86` | `chmod 0600` on each socket after `listen`. |
| `src/core/agent/runner-link.ts:79,83` | "Socket paths max out at 104 bytes" (macOS `sun_path`). A stale socket file is `rm`'d before listening. |
| `src/core/control-protocol.ts`, `src/core/ui-protocol.ts` | `control.sock` callers prove who they are with a token. **`ui.sock` has no token:** it relies on the 0700 folder and the 0600 socket. |

- **Linux:** this all works unchanged. `sun_path` is 108 bytes, and the 0700 folder plus 0600 mode protect the sockets as on macOS.
- **Windows:** this is the biggest IPC difference.
  - **Node's `net` doesn't use AF_UNIX on Windows.** It maps a `path` to a **named pipe**, and the path must be under `\\.\pipe\` or `\\?\pipe\` [N1]. libuv's pipe handle is named pipes on Windows, not AF_UNIX [N2]. Windows itself has had AF_UNIX since 10 build 17063 [W1], but Node doesn't expose it. The task's premise ("Node supports AF_UNIX on Windows 10+") is therefore wrong for our purposes.
  - **`chmod 0600` means nothing for a pipe.** Access is set by the pipe's security descriptor, and Node offers only `readableAll` / `writableAll` at `listen`.
  - **Unverified:** I believe the default descriptor gives other local users read access only. Read access alone can't send a request, but don't rely on it.
  - **Pipes vanish with their server** [N1], so the stale-socket `rm` isn't needed.
- **Recommendation (now):**
  - **Add `ipcAddress(name)`** to `paths.ts`. It returns a socket path on macOS and Linux, and `\\.\pipe\husshuss-<user>-<name>` on Windows.
  - **Add a token to the UI protocol's `hello`.** A random secret in a 0600 file, which the window reads. Then no transport relies on file modes alone. The WSL bridge (§5.1) needs this too.

### 2.3 Shells, PATH and tool locations

| Where | Assumption | Notes |
|---|---|---|
| `src/core/tmux/tmux.ts:7` | `SEARCH_PATH = /opt/homebrew/bin, /usr/local/bin, /usr/bin, /bin, /usr/sbin, /sbin`, the fixed PATH for every tmux call, agent and git call. | Homebrew paths are macOS-only. I1 replaces this. |
| `src/core/tmux/tmux.ts:25–27` | Clean environment: `LANG=en_US.UTF-8`, `SHELL=/bin/zsh`. | `/bin/zsh` is often missing on Linux. `en_US.UTF-8` may not be generated on minimal Linux, where `C.UTF-8` is the safe choice. |
| `src/core/tmux/server.ts:48` | Placeholder window runs `/bin/sh -c "… exec tail -f /dev/null"`. | POSIX only. |
| `src/core/tmux/tmux.ts:41–43` | `shellCommand`: POSIX single-quoting with `exec`. This is what keeps "Application Support" with its space working. | Correct for tmux on macOS, Linux and WSL. Irrelevant to a ConPTY host, which takes argv. |
| `src/agentd/worktrees.ts:289–291` | The setup script runs as `$SHELL -l -c script`, falling back to `/bin/zsh`. | Linux: fine, with `/bin/sh` as the fallback. Windows: no login shell. Run with Git Bash if present, else PowerShell, and the project's script must say which. |
| `src/core/agent/claude/adapter.ts:46` | `claude` is looked for in `SEARCH_PATH`, `~/.local/bin` and `~/.claude/local`. | `~/.local/bin` is also the native installer's spot on Linux [C1]. On Windows it's `%USERPROFILE%\.local\bin\claude.exe` [C1]. |
| `src/core/agent/codex/adapter.ts:14–17` | `codex` only in `SEARCH_PATH`. | Misses npm-global and nvm installs everywhere. That's I1. |
| `src/agentd/worktrees.ts:43,176` | `git` by name on the fixed PATH, so `/usr/bin/git` on macOS. | **macOS fresh-machine trap:** with no Command Line Tools, `/usr/bin/git` is a stub that fails and pops up Apple's "install developer tools" dialog. I2's git check must catch this before agentd runs git. **Check** in I8. |
| `scripts/setup.sh:1,17,30,67,74` | `#!/bin/zsh`, zsh's `read -q`, the Homebrew PATH, and `brew install --cask` for the CLIs. | Developer-only today. I7 splits it. The user check should be the agentd `doctor` request, which is portable, not shell. |

**Note for I1, on macOS too:** `$SHELL -l -c` misses PATH changes made in `~/.zshrc` or `~/.bashrc`. Those files are read only by *interactive* shells, and nvm's installer writes to them [assumption from nvm's install script; **Check**].
- **What I1 should run:** `$SHELL -l -i -c 'printf "\0%s\0" "$PATH"'`, with a timeout, taking only the text between the NUL markers so prompt and MOTD noise is ignored.
- **Fall back to known folders:** `~/.nvm/versions/node/*/bin`, `~/.volta/bin`, `~/.local/share/fnm`, `~/.local/bin`, and `npm prefix -g`/bin.

### 2.4 tmux itself

| Where | Assumption |
|---|---|
| `src/core/tmux/tmux.ts:9–20` | tmux is found on the fixed PATH. I3 moves this to the bundled binary. |
| `src/core/tmux/control.ts:71–84` | Control mode: `-C attach-session -f no-output,ignore-size`, and `refresh-client -B` subscriptions for pane deaths. Needs tmux 3.2 or later. |
| `src/core/tmux/pane-view.ts:51,89,95` | Terminal view: a control-mode client on a grouped session, keys sent with `send-keys -H` (hex), and `refresh-client -C WxH`. |
| `src/core/tmux/server.ts:57,61,66` | Input through `load-buffer`/`paste-buffer -p`, `send-keys`, and `capture-pane -J`. |
| `src/agentd/daemon.ts:419` | The copied attach command embeds the tmux path and `-L husshuss`. |
| `config/tmux.conf:4` | `default-terminal "tmux-256color"`. |

- **Linux:** identical, because tmux is native there.
- **Windows:** none of this exists natively (§5).
- **Notes for I3**, on macOS now and Linux later:
  - **terminfo.** A static tmux built against its own ncurses looks for `tmux-256color` in that ncurses's compiled-in terminfo folder.
    - **Unverified:** I believe macOS's own `/usr/share/terminfo` has no `tmux-256color` entry. Homebrew's tmux works because Homebrew's ncurses has it.
    - **Fix:** ship a small terminfo folder (`tmux-256color`, `xterm-256color`) in the app, and set `TERMINFO_DIRS` in `cleanEnvironment()`. Otherwise fall back to `default-terminal "screen-256color"`.
    - Programs in the panes (the runner, the CLIs' child processes) see the `TERM` too.
    - **Check** with a clean user account in I8.
  - **Socket location.** `-L husshuss` puts the server socket in `$TMUX_TMPDIR`, or `/tmp/tmux-<uid>/` (`/private/tmp` on macOS). A copied attach command only works if the user's shell resolves the same folder.
    - **Unverified risk:** periodic `/tmp` cleaners (macOS's daily `periodic`, systemd-tmpfiles on Linux) might remove an idle socket.
    - **Option:** use `-S <runtimeDir>/tmux.sock` everywhere instead of `-L`. That's one place in `Tmux.baseArgs` (`tmux.ts:73–75`) and the attach command. Worth deciding in I3, since changing it later orphans running servers.
  - **Signing.** On Apple Silicon every Mach-O must carry at least an ad-hoc signature, or it's killed at launch with "Code Signature Invalid" [A3]. The bundled tmux must be signed (`codesign -s - -f`) before the app is sealed. electron-builder's `identity: '-'` signs the app, but **Check** that it covers a binary in `extraResources`.

### 2.5 Processes, detaching and signals

| Where | Assumption | Linux | Windows |
|---|---|---|---|
| `src/main/agents.ts:103–107` | agentd is started `detached: true` and `unref()`'d, so it outlives the app. DESIGN §3.1 plans a LaunchAgent through `SMAppService` (`app.setLoginItemSettings({type:'agentService'})`, which is macOS-only). | A detached child lands in the desktop's cgroup scope for the app. **Use a systemd user unit** (§4.3). | Detached works, but agentd needs no console window (`windowsHide`). For start at login, use the Startup folder, a Run registry key or a Scheduled Task, not a Windows service, which runs in session 0 with no access to the user's tools. |
| `src/agentd/main.ts:61` | `SIGTERM` quits agentd cleanly. | Same. | Windows has no SIGTERM. The window already sends a `quit` request (`agents.ts:93`), so make that the only shutdown path. |
| `src/runner/main.ts:77,101,151–155` | The runner stops the CLI with `SIGTERM`, and handles `SIGTERM`/`SIGHUP` to restore the terminal. | Same. | `kill('SIGTERM')` force-kills on Windows. Interrupt by protocol (both CLIs have one), not by signal. |
| `src/agentd/worktrees.ts:290,300` | The setup script runs in its own process group (`detached`), and a timeout kills the group with `process.kill(-pid)`. | Same. | Negative pids don't exist on Windows. Use `taskkill /T /F /PID` or a Job Object. |
| `src/runner/main.ts:36–44` | Raw mode plus bracketed paste on the pane's TTY. | Same. | Works under ConPTY. Under WSL it's Linux. |
| `src/core/agent/runner-link.ts:167`, `src/core/agent/codex/adapter.ts:103`, `src/core/agent/claude/adapter.ts:106` | Helpers run as `process.execPath` with `ELECTRON_RUN_AS_NODE=1` (Electron's Node). | Same. In an AppImage, `process.execPath` sits inside a FUSE mount that goes away when the app quits (§4.1). | Same, but the Windows `.exe` is locked while it runs, which matters to the updater (§3.4). |

### 2.6 Window, menus, notifications and the rest of the UI

| Where | Assumption | Linux / Windows |
|---|---|---|
| `src/main/index.ts:14` | `titleBarStyle: 'hiddenInset'` (traffic lights inset in the window). | Use the default frame, or `titleBarOverlay` on Windows. The renderer's title-bar padding has to follow the platform. |
| `src/main/index.ts:42` | `window-all-closed` does nothing, so the app stays alive with no window, as on macOS. | With no dock there's nothing to reopen it from. Either quit (agentd keeps the agents, so nothing is lost) or add a tray icon. Quitting is simpler. |
| `src/main/menu.ts:15,20,26` | `appMenu`, `editMenu` and `windowMenu` roles. Every shortcut lives in the macOS menu bar (T41). | Fine, but `CmdOrCtrl+D` (fork), `+K`, `+F` and `+N` become Ctrl shortcuts. In the terminal view those keys belong to the shell (Ctrl-D is EOF, Ctrl-K kills to end of line). Let the terminal keep them while it has focus. |
| `src/renderer/App.tsx:100,309,313` | Hints say ⌘, ⌥ and ⇧. | Render per platform (Ctrl+N…). |
| `src/main/agents.ts:37–47`, `src/main/notifier.ts` | Notifications with buttons and a reply box. | Electron marks `hasReply` and the `reply` event as macOS and Windows; `closeButtonText` is macOS-only; and `actions` has no platform note on the API page [E2]. On Linux, expect plain notifications: clicking opens the app. Windows toasts need `app.setAppUserModelId` and a Start-menu shortcut (**Check**). |
| `src/main/index.ts:21` | `shell.openExternal`. | Portable. The code never shells out to `open`. |
| `src/renderer/App.tsx:268`, `ChatItem.tsx:88` | `navigator.clipboard`. | Portable. What's copied (a tmux attach command) is platform-specific; see §5. |
| `src/renderer/App.tsx:539` | The setup-script hint suggests `ln -s "$HUSSHUSS_PROJECT/.env" .`. | Windows symlinks need Developer Mode or admin. Suggest `copy` there. |

### 2.7 Packaging and build

| Where | Assumption |
|---|---|
| `electron-builder.yml:20–23` | Only a `mac:` section: `target: dir`, `identity: '-'` (ad-hoc). |
| `package.json` (`package` script) | `electron-builder --mac --dir`. |
| `package.json` (`test` script) | `ELECTRON_RUN_AS_NODE=1 electron …`. POSIX env syntax, so it fails in cmd.exe. Fine in CI on Linux and WSL. Windows CI would need `cross-env` or a tiny `.mjs` launcher. |
| DESIGN §3.5 | `asarUnpack: out/main/**`, because tmux panes and launchd start helper scripts as plain files. Portable. |

### 2.8 Paths with spaces, case and length

- **Spaces:** "Application Support" is in every agentd path. It works because `shellCommand` quotes and `execFile` takes argv. Windows has `C:\Users\First Last\…` too, and backslashes. Keep passing argv arrays, never strings, everywhere except the one tmux shell command.
- **Path length:** a worktree is `<supportDir>/worktrees/<repo>/<slug>-<8 hex>`, about 70 characters before the repo's own paths begin. On Windows, `MAX_PATH` is 260 unless long paths are enabled.
  - Git for Windows needs `core.longpaths=true`, which agentd can set per worktree.
  - Deep `node_modules` trees made by setup scripts will still hit tools that aren't long-path aware.
  - Keep the worktree root short on Windows (`%LOCALAPPDATA%\HussHuss\wt\`).
- **Case:** macOS and Windows file systems are case-insensitive by default; Linux's aren't. The code compares paths as strings in a few places (worktree lookup, the project's subfolder mapping in T23). Canonicalise with `realpath` before comparing. On macOS that also resolves `/var` → `/private/var`, which tests under `tmpdir()` already run into.

---

## 3. macOS distribution, unsigned

### 3.1 What macOS does with an unsigned or ad-hoc-signed download

- **Gatekeeper only checks quarantined files.** Apps that opt in mark their downloads with the `com.apple.quarantine` extended attribute: browsers, Mail, AirDrop, Messages. Gatekeeper assesses a file only when it carries that flag [A4][A5].
- **On Apple Silicon, code must be at least ad-hoc signed** to run at all [A3]. electron-builder already signs ad-hoc (`identity: '-'`). Everything nested (Electron helpers, the bundled tmux) must be too.
- **The old bypass is gone.** From macOS 15 Sequoia, Control-click › Open no longer bypasses Gatekeeper for software that isn't notarized [A1][A2]. The path now is:
  1. Open the app once and dismiss the warning.
  2. Go to System Settings › Privacy & Security, scroll down, and click **Open Anyway**.
  3. Confirm with an admin password.

  That has to be done once per app, and Apple's wording suggests once per new copy, so possibly after each update made through a quarantined download (**Check** in I8).
- **Unverified:** I expect a quarantined *ad-hoc-signed* app to get the "Apple could not verify 'HussHuss' is free of malware" dialog. An *unsigned* or broken-signature arm64 app gets "is damaged and can't be opened". I couldn't find a primary source that pins the exact wording on Sequoia or Tahoe.
- **The terminal fix:** `xattr -dr com.apple.quarantine /Applications/HussHuss.app` removes the flag, and the app opens without a prompt. This is the documented fix for users who downloaded the DMG.
- **App Translocation**, which matters to us in particular. A quarantined app opened straight from the DMG, or from Downloads, runs from a randomised read-only mount (`/private/var/folders/…/AppTranslocation/…`).
  - agentd and every runner are started from `process.execPath` and `app.asar.unpacked` under that path, and they **outlive the app**.
  - When the mount goes away, a later Resume or agentd restart can't find its files.
  - **Recommendation (I2):** on macOS, check `app.isInApplicationsFolder()` at start. If false, offer `app.moveToApplicationsFolder()`, which Electron provides, before starting agentd.
  - The curl install path never translocates.

### 3.2 Files fetched by curl, or by the app, aren't quarantined

- **Who sets the flag:** the downloading app sets it, through Launch Services, `LSFileQuarantineEnabled` in its Info.plist, or the quarantine API. Command-line tools such as `curl`, `scp` and `git` don't [A5][A6][A7].
  - Malware analyses use this exact gap, so it's well documented [A6].
  - Howard Oakley's December 2025 write-up still describes the downloading app as the one that decides [A5].
- **What that means for us:** an app installed with `curl … | bash` is never assessed by Gatekeeper. It still needs its ad-hoc signature to run on arm64.
- **Electron caveat:** files Electron saves through **Chromium's download manager** (`session.downloadURL`, `will-download`) are probably quarantined, because Chromium sets the flag on downloads. Files written by Node (`fetch` or `https` plus `fs`) are not. **Check** with `xattr -l` in I5's test.
- **Honest framing for the README:** this isn't a loophole we invented. It's how macOS treats files a user's own shell fetched. The trust the user gives is to our script, so the script must be short, readable, pinned to a tag, and verify a checksum.

### 3.3 Recommended install paths

1. **Primary:** `curl -fsSL https://github.com/<org>/<repo>/releases/latest/download/install.sh | bash` (I4). The script:
   - refuses anything but `Darwin arm64` for now, with a clear message. Later it switches on `uname -s`/`uname -m` (§6);
   - downloads `HussHuss-<ver>-mac-arm64.zip` and `SHA256SUMS` from the same release, and verifies with `shasum -a 256 -c`;
   - unpacks with `ditto -x -k`, which keeps the framework's symlinks, into a temporary folder;
   - moves it to `/Applications` if writable, else `~/Applications`, replacing an existing copy only after asking agentd (through the app's `hello`) that no agents run, or on `--force`;
   - runs `codesign --verify --deep` as a sanity check;
   - opens the app.

   It does not install tmux, because that's inside the app (I3). It doesn't install the CLIs either: the first-run screen does that (I2).
2. **Secondary:** a DMG on the same release page, for people who won't pipe to bash. The README carries the Open Anyway steps (§3.1) and the `xattr` alternative, with screenshots (I7).
3. **Not now: a Homebrew cask, in our own tap or the official one.**
   - **The official tap is closed to us.** Homebrew 5.0.0 (Nov 2025) deprecated `--no-quarantine` and casks without code signing. It disables Homebrew/homebrew-cask casks that fail Gatekeeper checks in September 2026 [H1], and 6.0.0 (June 2026) said that date still held [H2]. So a cask in the official tap is out.
   - **Our own tap still works, as far as the sources show** [H3]. That disable applies to Homebrew/homebrew-cask, and nothing I found says it reaches third-party taps. But:
     - Homebrew quarantines cask downloads, so users still hit Open Anyway. The only way around that is a `postflight` that strips the flag, which goes against the policy's intent and may be audited later (**Unverified**).
     - Since 6.0.0, a third-party tap must be explicitly trusted before Homebrew runs its code [H2], which adds a step.
   - It's two extra steps for no gain over curl. Revisit with a Developer ID, which would also get us into the official tap.

### 3.4 An in-app updater without Squirrel.Mac (I5)

- **Why not the standard updater:** Electron's `autoUpdater` (Squirrel.Mac) needs a signed app, according to Electron's code-signing docs [E1]. electron-updater's macOS path is built on it. So I5 writes its own. It's small:
  1. **Check:** the window process `fetch`es the latest release from GitHub's API (`/repos/<o>/<r>/releases/latest`) at start and every 6 hours. It compares the version and shows an "Update available" item in the status bar. Never automatic: the user clicks.
  2. **Download** the zip and `SHA256SUMS` with Node `fetch` into `supportDir()/updates/<ver>/`, and verify the hash.
     - A checksum file in the same release only catches corruption, not a compromised release. Also ship a detached **ed25519 signature** (minisign-style) over `SHA256SUMS`, with the public key built into the app. That's cheap, and it's the thing that actually stands in for code signing.
  3. **Unpack** with `ditto -x -k` and run `codesign --verify --deep` on the new bundle.
  4. **Swap the bundle:**
     - Move the running bundle to `supportDir()/old/<oldver>.app` (a rename on the same volume where possible).
     - Move the new one into its place, start a small detached `/bin/sh` that waits for the app's pid to exit and then `open`s the new bundle, and quit.
     - Agents keep running throughout, because agentd and the runners are separate processes.
  5. **Old helpers:** running runners were started from the old bundle's Electron binary and scripts. Keep `old/<ver>.app` until agentd reports that no runner from that build is left, then delete it. Deleting it at once risks crashing them on a lazily loaded framework file (**Unverified**, but cheap to avoid).
  6. **agentd:**
     - **Today:** the window replaces an agentd from another build as soon as it connects (`src/main/agents.ts:86–99`, the stamp check). Runners reconnect to the new one (T20).
     - **The gap:** that's safe only while the runner ↔ agentd protocol is unchanged.
     - **I5's rule:** add a protocol version to the runner's `hello`. The window replaces agentd at once when it matches, and otherwise only while no agents run. The task text says "only while no agents run", which is the conservative half of that.
- **Write access:** if `/Applications/HussHuss.app` isn't writable by the user (installed by another admin), fall back to telling the user to rerun `install.sh`.
- **Same design on the other platforms:**
  - **Linux:** a tarball swap of `~/.local/share/husshuss/app`.
  - **Windows:** a running `.exe` can be renamed but not deleted, so the swap works by rename, and the old folder is kept until no runner uses it. This is why step 5 is worth building generically.

---

## 4. Linux (L1)

### 4.1 Packaging

| Format | For | Against | Verdict |
|---|---|---|---|
| **Tarball** (`.tar.gz`) plus `install.sh` | Same flow as macOS. One artifact per arch. The user installs to `~/.local/share/husshuss/app` with a `.desktop` file in `~/.local/share/applications`. No root. | No system integration beyond that. | **Ship first.** |
| **`.deb`** (and `.rpm` later) | System menus and dependencies declared (`libnss3`, `libgtk-3-0`, …), and electron-builder builds it. | Needs root to install. Updates through our updater fight the package manager, so a `.deb` install should only *notify* about updates. | **Ship second.** |
| **AppImage** | One file, runs on most distros. | It runs from a FUSE mount under `/tmp/.mount_*` that **disappears when the app exits**, but agentd and the runners are started from `process.execPath` and must outlive the app. Also needs `libfuse2`, which newer Ubuntu doesn't install by default (**Check**), and Electron's sandbox runs into Ubuntu 24.04's AppArmor limits on unprivileged user namespaces (**Check**). | Only if it copies the helpers' runtime (Electron binary plus `out/main`) to `~/.local/share/husshuss/runtime/<ver>` on first start, and runs agentd from there. Defer. |
| Flatpak / Snap | Store reach. | The sandbox blocks running arbitrary CLIs, tmux and git on the host. It's a poor fit for a tool whose job is to run host programs. | No. |

### 4.2 Static tmux

- **How to build it:** in an Alpine (musl) container, link libevent and ncurses statically, and build `utf8proc` in or leave it out. Do it for `x86_64` and `aarch64` (an `ubuntu-24.04-arm` runner, or QEMU).
  - musl is the usual route because glibc static binaries can't safely use NSS (`getpwuid`), and tmux calls it.
  - There are community scripts (`mjakob-gh/build-static-tmux`, `pythops/tmux-linux-binary`) [T1][T2] but no official static releases. Build our own in CI from a pinned tmux tarball with a checksum, the same as I3 does for macOS.
- **Bundle a terminfo folder and set `TERMINFO_DIRS`** (§2.4), because a static ncurses can't count on the distro's terminfo path.
- **The CLIs on Linux:** Claude Code's native build supports Ubuntu 20.04+, Debian 10+ and Alpine 3.19+. It installs to `~/.local/bin` with versions under `~/.local/share/claude`, and has apt, dnf and apk repositories [C1]. Codex installs with npm or its shell installer [X1].

### 4.3 agentd: systemd user service, not a detached process

- **The problem with detaching:** a detached child of a desktop app usually lands in that app's systemd scope (`app-gnome-HussHuss-<pid>.scope` or similar). Whether it survives depends on the desktop and on logind's `KillUserProcesses` (**Unverified** per distro).
- **Ship `~/.config/systemd/user/husshuss-agentd.service` instead,** installed by the app on first run:
  - `ExecStart=<runtime>/HussHuss <agentd.js>`, with `Environment=ELECTRON_RUN_AS_NODE=1`.
  - `Restart=on-failure`.
  - **`KillMode=process`.** This is critical. With the default `control-group`, stopping or restarting the unit kills every process in its cgroup, and that includes the tmux server agentd started and with it every agent. Alternatively, start tmux in its own scope with `systemd-run --user --scope`.
  - `WantedBy=default.target` for start at login. `loginctl enable-linger` is optional, for agents that keep running after logout.
- The app talks to it as it does today: connect, and if nobody answers, `systemctl --user start husshuss-agentd`.
- **The same lesson applies to macOS's planned LaunchAgent** (DESIGN §3.1). By default launchd kills the job's process group when the job exits (the `AbandonProcessGroup` key). tmux daemonises with `setsid`, so it should be in its own group and survive, but **Check** this when the LaunchAgent lands: kill agentd, and the agents must live.
- **Fallback:** where systemd isn't available, keep today's detached start.

### 4.4 Everything else

- **Data folders:** XDG folders as in §2.1. The tmux socket goes in `$XDG_RUNTIME_DIR` (with `-S`, §2.4), which is per user, mode 0700 and on tmpfs. That's fine: after a reboot the agents are gone anyway, and DESIGN §6 handles that.
- **Notifications:** libnotify through Electron. Expect no buttons and no reply box (§2.6). Clicking opens the chat.
- **Paths with spaces:** rare on Linux, and handled anyway.

---

## 5. Windows (W1)

tmux doesn't run natively on Windows. The code's dependence on tmux is concentrated in `src/core/tmux/` plus the attach command (`daemon.ts:419`). The runner already talks to the CLI over **pipes, not a terminal** (DESIGN §3.3). So the terminal layer only serves the human view of each agent, and a non-tmux host is realistic.

### 5.1 Options

| | Option | Pros | Cons |
|---|---|---|---|
| 1 | **Require WSL2. agentd, tmux, the runners and the CLIs run inside WSL, and the window runs on Windows.** | Reuses the Linux port (L1) almost entirely, tmux and control mode included. Both CLIs support WSL [C1][X1]. Claude Code's sandboxing works only in WSL2, not natively [C1]. Real `tmux attach` from a WSL terminal still works. | **IPC across the VM boundary:** AF_UNIX interop between Windows and WSL worked in WSL1, but community reports say it's broken in WSL2, which is a Hyper-V VM [W2][W3]. Bridge it with **`wsl.exe -d <distro> -- <runtime>/node <bridge.js>`**, which speaks the UI protocol over stdio: no TCP port, and only the user can start it. Or use TCP on `localhost` with the UI token (§2.2). **Projects must live in the WSL file system,** because `/mnt/c` is slow over 9P, so the folder picker has to show `\\wsl$\<distro>\…` and map paths with `wslpath`. **agentd needs a Linux runtime in WSL:** ship the Linux build (Electron or plain Node 24 linux-x64) inside the Windows app and copy it into WSL on first run. Users need WSL2 and a distro installed, plus the CLIs and their logins inside WSL, separate from any Windows installs. |
| 2 | **A ConPTY session host behind the tmux layer's interface.** A long-lived `ptyhost` process owns one ConPTY per agent through **node-pty** [P1]. It keeps the scrollback in `@xterm/headless` for snapshots, and serves create, kill, list, paste, keys, resize, capture and output streams, plus death events with exit codes. The attach command becomes `husshuss attach <agent>`, a small console client. | Fully native: no WSL. Matches where the CLIs are going: Claude Code installs natively with PowerShell or WinGet [C1], and OpenAI now recommends Codex's native Windows sandbox by default [X1]. The same host could later replace tmux on macOS and Linux if we ever wanted that (not recommended). | **A native module** (node-pty), so we break "the app ships no native modules" (DESIGN §3.5) and rebuild it for each Electron version. Prebuilt forks exist with mixed Electron coverage [P1][P2]. node-pty requires Windows 10 1809 or later [P1]. **We reimplement what tmux gives us:** a server that outlives agentd (so `ptyhost` must be separate from agentd and as dumb as possible), reattach, grouped views, scrollback and `remain-on-exit`. **No real `tmux attach`:** the T45 attach behaviour must be rebuilt in our client. The runner's raw-mode and bracketed-paste handling must be re-tested under ConPTY. Windows CLI quirks: npm installs `codex.cmd`, which `spawn` can't run without a shell, so resolve the real executable. Claude Code's Bash tool wants Git Bash [C1]. |
| 3 | **psmux**: a Rust tmux reimplementation on ConPTY that "speaks the tmux command language" [T3]. | Could slot in as the `tmux` executable with few changes. | A young, single-project dependency. Its docs I found don't mention control mode (`-C`), `refresh-client -B` subscriptions or `send-keys -H`, which we depend on (**Unverified**). Licence and maintenance risk. Watch it, but don't build on it. |
| 4 | **tmux from MSYS2 or Cygwin.** | It's real tmux. | Cygwin ptys aren't consoles. Native programs (Electron's Node, `claude.exe`) under Cygwin's pty historically saw pipes rather than a TTY. Newer Cygwin can use ConPTY, but I couldn't confirm it's reliable for our raw-mode runner (**Unverified**). It also brings in a whole POSIX runtime. No. |
| 5 | **No terminal at all on Windows**: drop the terminal view and attach. | Least work. | Loses a core promise (improved-prompt.md: every agent is attachable). Only as a stopgap. |

### 5.2 Recommendation

- **W1 phase 1 is option 1 (WSL2).** It's mostly the Linux port plus the `wsl.exe` stdio bridge and path mapping. It gets Windows users a working app soonest. It also suits the users most likely to want HussHuss today, who already work in WSL2 for Linux toolchains.
- **W1 phase 2 is option 2 (ConPTY `ptyhost`),** only if users ask for native.
- **What to do now** is make option 2 possible without touching the agents code:
  - **Name the seam.** Extract an interface `SessionHost` from today's `TmuxServer`, with `start`, `createWindow`, `killWindow`, `windows`, `paste`, `sendKeys`, `capture`, `kill`, `attachCommand(window)` and `openView(window, size)`. Then `TmuxControlClient` events (window closed or renamed, pane died with status) become `SessionHost.events`, and `PaneView` becomes the `openView` result.
  - **Keep tmux words out of callers.** `agent.tmux_window` stays a column, but callers treat it as an opaque handle.
  - **Keep everything argv-based.** `shellCommand` stays a tmux-implementation detail.

### 5.3 Other Windows notes

- **Named pipes:** see §2.2. Pipes go away with agentd, which is fine because runners already reconnect (T20).
- **Git worktrees:**
  - **Long paths** (§2.8): set `core.longpaths=true` on worktrees agentd creates.
  - **Line endings:** `core.autocrlf` differences between the user's checkout and an agent's worktree show up as whole-file diffs in reviews. Honour the repo's `.gitattributes`, and don't set `autocrlf` ourselves.
  - **Mixing WSL and Windows git on one repo:** git records worktree locations as absolute paths in `.git/worktrees/*/gitdir` and in each worktree's `.git` file, as `/home/…` in WSL and `C:/…` on Windows. A repo whose worktrees were made by one side can't be managed by the other. In option 1, everything must be WSL git on WSL paths. Refuse `/mnt/c/...` projects, or warn that they're slow and two-sided.
  - **Files locked** by a running process (an editor, a dev server) make `git worktree remove` fail on Windows. The cleanup in T29 must report this, not ignore it.
- **The setup script's shell:** there's no login shell (§2.3). Store a `shell` choice per project (`bash` through Git Bash, or `pwsh`).
- **Electron app type:** helpers started with `ELECTRON_RUN_AS_NODE` from a GUI-subsystem `.exe` have no console. That's fine for pipes. A ConPTY host gives the runner its console.
- **Antivirus:** Defender scanning thousands of worktree files is slow. Document adding the worktrees folder to the exclusions (**Check** the cost in W1).
- **Installer:** NSIS through electron-builder, per user (`%LOCALAPPDATA%\Programs\HussHuss`, no admin), unsigned. SmartScreen will warn ("Windows protected your PC" › More info › Run anyway), which is the Windows counterpart of Open Anyway. Also an `install.ps1` (`irm … | iex`) on the same model as `install.sh`.
  - **Unverified:** whether files fetched by PowerShell `irm`/`Invoke-WebRequest` get the Mark of the Web. I believe they don't, which would make it the counterpart of curl's missing quarantine.

---

## 6. What to make platform-neutral in I1–I5 now

| Task | Make neutral now | Leave macOS-only for now |
|---|---|---|
| **I1** tool discovery | One module, `src/core/tools.ts`, with `locate(name): {path, source} \| {missing, tried[]}` for tmux, git, claude, codex and node. Platform tables of known folders (macOS and Linux share most; Windows adds `.exe`/`.cmd` and `%APPDATA%\npm`). The login-shell PATH probe is POSIX-only (`$SHELL -l -i -c` with NUL markers, §2.3). On Windows, read PATH from the registry instead. Manual overrides are stored by tool name, not path format. `cleanEnvironment()` builds PATH with `path.delimiter`. Retire `SEARCH_PATH` and the three `locate*` functions. | Homebrew folders appear only in the darwin table. |
| **I2** first-run screen | The agentd `doctor` request returns a list of `{id, ok, version, fix: {kind: 'install'\|'signIn'\|'command', command, url}}`, with commands chosen per platform by agentd. The screen just renders the list. setup.sh's user half calls the same request (I7), and PowerShell can later too. | The git check's Command Line Tools stub detection (§2.3), and the move-to-Applications check (§3.1). |
| **I3** bundled tmux | `bundled(name)` resolves `<resourcesPath>/bin/<platform>-<arch>/<name>` when packaged, and `vendor/<platform>-<arch>/` in development. A pinned version and source checksum go in one manifest, used by both the macOS and the (future) Linux build scripts. Bundle terminfo and set `TERMINFO_DIRS` (§2.4). Decide `-L` vs `-S <runtimeDir>/tmux.sock` (§2.4). | The arm64 build and ad-hoc signing. |
| **I4** release workflow | The GitHub Actions workflow is a **matrix from day one** with one entry (`macos-14`, arm64). Artifacts are named `HussHuss-<ver>-<os>-<arch>.<ext>`. A final job aggregates `SHA256SUMS` (plus its signature, §3.4) and a `latest.json` keyed by `<os>-<arch>`. `install.sh` switches on `uname -s`/`uname -m` and prints "not supported yet" for others. Adding `ubuntu-24.04`, `ubuntu-24.04-arm` and `windows-latest` later is then a matrix line. | The DMG target and Gatekeeper instructions. |
| **I5** updater | The check, download, verification, "keep the old build until no runner uses it" and the agentd protocol-version rule are all platform-neutral. Put them in one module with a per-platform `swapAndRelaunch()`. | The `ditto`/`codesign`/`open` swap. |
| **I7** README | Write install sections per OS, with Linux and Windows marked "not yet". | |

**Not yet:** don't build Linux or Windows artifacts, the `wsl.exe` bridge or a ConPTY host. Don't add a CI matrix beyond macOS until L1.

---

## 7. Sources

Accessed 2026-12-15.

- **[A1]** Apple Developer News, "Updates to runtime protection in macOS Sequoia": https://developer.apple.com/news/?id=saqachfa
- **[A2]** MacRumors, "macOS Sequoia Makes It Harder to Override Gatekeeper Security" (2024-08-06): https://www.macrumors.com/2024/08/06/macos-sequoia-gatekeeper-security-change/
- **[A3]** Apple Developer Forums, "code must be at least ad hoc signed on Apple silicon": https://developer.apple.com/forums/thread/698167; Go issue 42684 on unsigned arm64 binaries being killed: https://golang.org/issue/42684
- **[A4]** Eclectic Light, "Quarantine and the quarantine flag": https://eclecticlight.co/2020/10/29/quarantine-and-the-quarantine-flag/
- **[A5]** Eclectic Light, "Who decides to quarantine files?" (2025-12-08): https://eclecticlight.co/2025/12/08/who-decides-to-quarantine-files/
- **[A6]** Unit 42, Gatekeeper bypass analysis (curl downloads lack the flag): https://unit42.paloaltonetworks.com/gatekeeper-bypass-macos ; MITRE ATT&CK T1553.001: https://attack.mitre.org/techniques/T1553/001/
- **[A7]** Apple Community, "Apps downloaded via curl bypass Gatekeeper": https://discussions.apple.com/thread/256200611
- **[H1]** Homebrew 5.0.0 release notes: https://brew.sh/2025/11/12/homebrew-5.0.0/
- **[H2]** Homebrew 6.0.0 release notes: https://brew.sh/2026/06/11/homebrew-6.0.0/
- **[H3]** Examples of third-party taps carrying unsigned casks after the September 2026 disable: https://github.com/unvelt/homebrew-tap, https://github.com/homebrew-community/homebrew-casks ; Homebrew discussion #6482: https://github.com/orgs/Homebrew/discussions/6482
- **[E1]** Electron, Code Signing ("Squirrel.Mac requires the app to be signed"): https://www.electronjs.org/docs/latest/tutorial/code-signing
- **[E2]** Electron, Notification API (platform annotations): https://www.electronjs.org/docs/latest/api/notification
- **[N1]** Node.js `net` docs, "Identifying paths for IPC connections": https://nodejs.org/api/net.html
- **[N2]** libuv, `uv_pipe_t` (named pipes on Windows): https://docs.libuv.org/en/v1.x/pipe.html
- **[W1]** Microsoft, "AF_UNIX comes to Windows" (2017): https://devblogs.microsoft.com/commandline/af_unix-comes-to-windows/
- **[W2]** Microsoft, "Windows/WSL interop with AF_UNIX" (2018, WSL1 era): https://devblogs.microsoft.com/commandline/windowswsl-interop-with-af_unix/
- **[W3]** WSL issue on AF_UNIX interop in WSL2: https://github.com/microsoft/WSL/issues/4240 (cited by community threads; not an official status statement)
- **[C1]** Claude Code, Advanced setup (platforms, Windows native and WSL, install paths, Linux packages): https://code.claude.com/docs/en/setup
- **[X1]** OpenAI Codex on Windows (native sandbox recommended by default; WSL for Linux-native workflows): https://developers.openai.com/codex/windows (redirects to https://learn.chatgpt.com/docs/windows/windows-sandbox)
- **[P1]** microsoft/node-pty (ConPTY, Windows 10 1809+): https://github.com/microsoft/node-pty
- **[P2]** Prebuilt node-pty forks: https://www.npmjs.com/package/@lydell/node-pty , https://github.com/oznu/node-pty-prebuilt-multiarch
- **[T1]** mjakob-gh/build-static-tmux: https://github.com/mjakob-gh/build-static-tmux
- **[T2]** pythops/tmux-linux-binary: https://github.com/pythops/tmux-linux-binary
- **[T3]** psmux: https://github.com/jaypume/psmux (docs at https://docs.rs/crate/psmux)
