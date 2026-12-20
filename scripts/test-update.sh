#!/bin/bash
# Tests the in-app updater (I5) end to end on this Mac, with a throwaway copy of the app:
#   1. builds two copies named HussHussUpdateTest (versions 0.0.1 and 0.0.2), with their own support folder,
#      tmux server and agentd, so the installed HussHuss, its agentd and its agents are never touched;
#   2. installs 0.0.1 into a temporary folder and serves 0.0.2 as a local release (zip, SHA256SUMS, release list);
#   3. opens 0.0.1, waits for it to offer 0.0.2, and installs it the way the sidebar's Install does;
#   4. checks the swap: 0.0.2 in place and running, signature intact, no quarantine flag, agentd replaced,
#      the old copy kept while its agentd ran and deleted once it's gone.
# With --agent, a Claude Code agent started in 0.0.1 must still answer through 0.0.2's agentd (two short turns).
#
# Usage: scripts/test-update.sh [--agent] [--keep]   (needs vendor/tmux from scripts/build-tmux.sh, and node_modules)
#   --keep  leave the temporary folder (logs) instead of deleting it
# Opens a HussHussUpdateTest window for about two minutes; leave it alone (its setup screen's Move to Applications
# would move the test copy into /Applications).

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME=HussHussUpdateTest
APP_ID=local.husshuss.update-test
OLD=0.0.1 NEW=0.0.2
SUPPORT="$HOME/Library/Application Support/$NAME"
with_agent=0 keep=0
for arg in "$@"; do
  case "$arg" in --agent) with_agent=1 ;; --keep) keep=1 ;; *) echo "test-update: unknown option $arg" >&2; exit 2 ;; esac
done
[[ -x "$ROOT/vendor/tmux/dist/bin/tmux" ]] || { echo "test-update: no vendor/tmux; run scripts/build-tmux.sh" >&2; exit 1; }
[[ ! -e "/Applications/$NAME.app" ]] || { echo "test-update: /Applications/$NAME.app is left from an earlier run; move it to the Trash first" >&2; exit 1; }
[[ ! -e "$SUPPORT" ]] || { echo "test-update: $SUPPORT exists (a run that didn't clean up?); remove it first" >&2; exit 1; }

# The physical path (/tmp is a link to /private/tmp): processes report it, and the updater compares paths.
WORK="$(cd "$(mktemp -d /tmp/husshuss-test-update.XXXXXX)" && pwd -P)"
APPS="$WORK/apps" APP="$WORK/apps/$NAME.app"
SERVER=""
checks=0
pass() { checks=$((checks + 1)); printf '  PASS  %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1" >&2; exit 1; }
pids_of() { pgrep -f "^$APP/Contents/MacOS/$NAME$1" || true; }  # processes started from the installed test copy
cleanup() {
  set +e
  [[ -n "$SERVER" ]] && { kill "$SERVER"; wait "$SERVER"; } 2>/dev/null
  # The window first: it would start a new agentd when its own goes. Then everything else from the test copies.
  pkill -f "^$APP/Contents/MacOS/$NAME( --inspect=[0-9]+)?$" 2>/dev/null; sleep 2
  for _ in 1 2 3; do pkill -f "^$APP/Contents/MacOS/$NAME" 2>/dev/null; sleep 1; done
  "$ROOT/vendor/tmux/dist/bin/tmux" -L "$(echo "$NAME" | tr '[:upper:]' '[:lower:]')" kill-server 2>/dev/null
  sleep 1
  cp "$SUPPORT/update.log" "$WORK/" 2>/dev/null
  rm -rf "$SUPPORT" "$HOME/Library/Preferences/$APP_ID.plist" "$HOME/Library/Saved Application State/$APP_ID.savedState"
  # The build in out/ has the test copy's name: rebuild the real one.
  (cd "$ROOT" && npx electron-vite build >/dev/null 2>&1) || echo "test-update: couldn't rebuild out/; run npx electron-vite build" >&2
  if (( keep )); then echo "Logs kept in $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

echo "Building $NAME $OLD and $NEW"
cd "$ROOT"
HUSSHUSS_APP_NAME="$NAME" npx electron-vite build >"$WORK/build.log" 2>&1
for version in "$OLD" "$NEW"; do
  CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac zip --arm64 --publish never \
    -c.productName="$NAME" -c.appId="$APP_ID" -c.extraMetadata.productName="$NAME" -c.extraMetadata.version="$version" \
    -c.directories.output="$WORK/build-$version" >>"$WORK/build.log" 2>&1
done
zip_of() { echo "$WORK/build-$1/$NAME-$1-mac-arm64.zip"; }
[[ -f "$(zip_of $OLD)" && -f "$(zip_of $NEW)" ]] || fail "the builds made no zips (see $WORK/build.log)"

# The release, as GitHub serves it. The updater looks for HussHuss-<version>-mac-arm64.zip.
REL="$WORK/release"
mkdir -p "$REL/api" "$APPS"
RELZIP="HussHuss-$NEW-mac-arm64.zip"
cp "$(zip_of $NEW)" "$REL/$RELZIP"
(cd "$REL" && shasum -a 256 "$RELZIP" >SHA256SUMS)
PORT="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
URL="http://127.0.0.1:$PORT"
printf '[{"tag_name":"v%s","prerelease":false,"draft":false,"html_url":"%s/notes","assets":[{"name":"%s","browser_download_url":"%s/%s"},{"name":"SHA256SUMS","browser_download_url":"%s/SHA256SUMS"}]}]\n' \
  "$NEW" "$URL" "$RELZIP" "$URL" "$RELZIP" "$URL" >"$REL/api/releases"
python3 -I -m http.server "$PORT" --bind 127.0.0.1 --directory "$REL" >"$WORK/http.log" 2>&1 &
SERVER=$!

ditto -x -k "$(zip_of $OLD)" "$APPS"
version_of() { /usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist"; }
[[ "$(version_of)" == "$OLD" ]] || fail "the installed test copy isn't $OLD"

# Evaluates JavaScript in the test copy's window process, over its inspector.
INSPECT="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
main_eval() {
  node --input-type=module -e '
    const [port, expression] = process.argv.slice(1)
    const [target] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
    ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }))
    ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id !== 1) return; console.log(msg.result.result?.value ?? ""); process.exit(0) }
    setTimeout(() => process.exit(0), 5000)' "$INSPECT" "$1"
}
renderer_eval() { main_eval "process.mainModule.require('electron').BrowserWindow.getAllWindows()[0]?.webContents.executeJavaScript($(node -p 'JSON.stringify(process.argv[1])' "$1"))"; }

echo "Opening $NAME $OLD"
HUSSHUSS_UPDATE_API_URL="$URL/api/releases" "$APP/Contents/MacOS/$NAME" --inspect="$INSPECT" >"$WORK/app-old.log" 2>&1 &
OLD_PID=$!
for _ in $(seq 1 60); do curl -fs "127.0.0.1:$INSPECT/json/list" >/dev/null 2>&1 && break; sleep 0.5; done
for _ in $(seq 1 60); do [[ -S "$SUPPORT/ui.sock" && -n "$(pids_of '.*agentd.js')" ]] && break; sleep 0.5; done
OLD_AGENTD="$(pids_of '.*agentd.js')"
[[ -n "$OLD_AGENTD" ]] && pass "$OLD started its own agentd (pid $OLD_AGENTD), apart from HussHuss's" || fail "no agentd from the test copy"

# The UI protocol over agentd's socket: launch, send, and wait for a turn to finish.
ui() {
  node --input-type=module -e '
    import { connect } from "node:net"
    const [sock, cmd, a, b] = process.argv.slice(1)
    const s = connect(sock); let id = 0, buf = "", agent, text = ""
    const pending = new Map()
    const call = (body) => new Promise((resolve, reject) => { pending.set(++id, (p) => (p.error ? reject(new Error(p.error.message)) : resolve(p.result))); s.write(JSON.stringify({ ...body, id }) + "\n") })
    s.on("data", (d) => {
      buf += d; const lines = buf.split("\n"); buf = lines.pop()
      for (const line of lines) {
        const p = JSON.parse(line)
        if (p.type === "reply") pending.get(p.id)?.(p)
        if (p.type === "entry" && p.agent === agent) {
          const e = p.entry.event
          if (e.type === "textDelta") text += e.text
          if (e.type === "turnFinished") { console.log(text.trim()); process.exit(0) }
        }
      }
    })
    s.on("connect", async () => {
      if (cmd === "launch") { const info = await call({ type: "launch", kind: "claude-code", name: "update-test", workingDirectory: a, readOnly: true, git: "init" }); agent = info.id; console.error(agent) }
      else agent = a
      await call({ type: "watch", agent })
      await call({ type: "send", agent, text: b })
      setTimeout(() => { console.log("TIMEOUT"); process.exit(1) }, 120000)
    })' "$SUPPORT/ui.sock" "$@"
}
if (( with_agent )); then
  mkdir -p "$WORK/project"
  AGENT_ID="$(ui launch "$WORK/project" 'Reply with exactly BEFORE-UPDATE-OK and nothing else.' 2>"$WORK/agent-id" | tail -1)"
  [[ "$AGENT_ID" == *BEFORE-UPDATE-OK* ]] && pass "a Claude Code agent answered in $OLD" || fail "the agent's first answer: $AGENT_ID"
  AGENT_ID="$(tail -1 "$WORK/agent-id")"
fi

# A first launch opens the setup screen, which has no sidebar: click Start once its checks are done.
for _ in $(seq 1 60); do
  [[ "$(renderer_eval "[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Start' && !b.disabled)?.click(), document.querySelector('.setup-screen') ? 'setup' : 'app'")" == app ]] && break
  sleep 1
done
for _ in $(seq 1 60); do [[ "$(renderer_eval "document.querySelector('.side-update')?.textContent ?? ''")" == *"$NEW"* ]] && break; sleep 1; done
offer="$(renderer_eval "document.querySelector('.side-update')?.textContent ?? ''")"
[[ "$offer" == *"$OLD → $NEW"* ]] && pass "$OLD offers the update: $offer" || fail "no update offered (the window says: '$offer')"
# A picture of the window with the offer, for reports (kept with --keep).
main_eval "(async () => { const w = process.mainModule.require('electron').BrowserWindow.getAllWindows()[0]; process.mainModule.require('fs').writeFileSync('$WORK/offer.png', (await w.webContents.capturePage()).toPNG()); return 'ok' })()" >/dev/null || true

echo "Installing $NEW"
renderer_eval "void window.husshuss.update('install'), 'started'" >/dev/null || true
# Unpacking and checking the signature (codesign --deep) can take a while on a cold disk.
for _ in $(seq 1 360); do kill -0 "$OLD_PID" 2>/dev/null || break; sleep 0.5; done
kill -0 "$OLD_PID" 2>/dev/null && fail "$OLD didn't quit to install the update; the window says: '$(renderer_eval "document.querySelector('.side-update')?.textContent + ' ' + (document.querySelector('.side-update')?.title ?? '')")' (see $WORK/app-old.log)"
for _ in $(seq 1 60); do grep -q "installed the update" "$SUPPORT/update.log" 2>/dev/null && break; sleep 0.5; done
grep -q "installed the update" "$SUPPORT/update.log" && pass "the swap helper installed it: $(grep 'installed the update' "$SUPPORT/update.log" | tail -1)" || fail "no swap (see $SUPPORT/update.log)"
[[ "$(version_of)" == "$NEW" ]] && pass "$APP is now $NEW" || fail "$APP is $(version_of)"
codesign --verify --deep --strict "$APP" && pass "its signature is intact (codesign --verify --deep --strict)" || fail "broken signature"
[[ -z "$(xattr -p com.apple.quarantine "$APP" 2>/dev/null)" ]] && pass "no quarantine flag (xattr: $(xattr "$APP" | tr '\n' ' '))" || fail "the update is quarantined"
for _ in $(seq 1 30); do grep -q "the old copy" "$SUPPORT/update.log" && break; sleep 0.5; done
grep -q "kept the old copy" "$SUPPORT/update.log" && pass "the old copy was kept while $OLD's agentd ran from it" || fail "the old copy wasn't kept while its agentd ran"

for _ in $(seq 1 60); do [[ -n "$(pids_of '$')" ]] && break; sleep 0.5; done
[[ -n "$(pids_of '$')" ]] && pass "$NEW was opened again (pid $(pids_of '$'))" || fail "the new copy didn't open"
for _ in $(seq 1 120); do new="$(pids_of '.*agentd.js')"; [[ -n "$new" && "$new" != "$OLD_AGENTD" ]] && ! kill -0 "$OLD_AGENTD" 2>/dev/null && break; sleep 0.5; done
new="$(pids_of '.*agentd.js')"
[[ -n "$new" && "$new" != "$OLD_AGENTD" ]] && ! kill -0 "$OLD_AGENTD" 2>/dev/null && pass "$NEW replaced $OLD's agentd (pid $OLD_AGENTD → $new)" || fail "agentd wasn't replaced (now: ${new:-none})"

if (( with_agent )); then
  answer="$(ui send "$AGENT_ID" 'Reply with exactly AFTER-UPDATE-OK and nothing else.' | tail -1)"
  [[ "$answer" == *AFTER-UPDATE-OK* ]] && pass "the agent from $OLD answers through $NEW's agentd" || fail "the agent's answer after the update: $answer"
fi

# The new copy deletes the old one a minute after it starts, once nothing from it runs.
for _ in $(seq 1 100); do [[ -z "$(ls -A "$APPS/.husshuss-update" 2>/dev/null)" ]] && break; sleep 1; done
leftover="$(ls -A "$APPS/.husshuss-update" 2>/dev/null)"
if [[ -z "$leftover" ]]; then pass "the old copy was deleted once its agentd was gone"
elif (( with_agent )) && [[ "$leftover" == old-* ]]; then pass "the old copy stays while the agent's runner from $OLD still runs ($leftover)"
else fail "left in .husshuss-update: $leftover; running from the app now (etime, args): $(/bin/ps -axww -o etime=,args= | grep -F "$APP/Contents/MacOS/" | grep -v grep | cut -c1-160)"; fi

echo "All $checks checks passed."
