#!/bin/bash
# Checks what `npm run package` built (I4): the app, the zip and the DMG each hold an ad-hoc signed
# HussHuss.app that passes `codesign --verify --deep --strict`, with the bundled tmux and the helpers
# that run outside the window (agentd, runner, MCP shim in app.asar.unpacked/out/main) inside the seal.
# A broken signature on arm64 means "HussHuss is damaged and can't be opened", so fail the build instead.
#
# Usage: scripts/verify-package.sh [dist-folder]   (default: dist)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="${1:-$ROOT/dist}"
VERSION="$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")"
ARCH=arm64
ZIP="$DIST/HussHuss-$VERSION-mac-$ARCH.zip"
DMG="$DIST/HussHuss-$VERSION-mac-$ARCH.dmg"

fail() { echo "verify-package: $*" >&2; exit 1; }

# check <HussHuss.app> <label>
check() {
  local app="$1" label="$2" res="$1/Contents/Resources" unpacked="$1/Contents/Resources/app.asar.unpacked/out/main"
  [[ -d "$app" ]] || fail "$label: no $app"
  codesign --verify --deep --strict "$app" 2>&1 || fail "$label: codesign --verify --deep --strict failed"
  # Captured first: `grep -q` stopping early would make codesign die of SIGPIPE under pipefail.
  local info
  info="$(codesign -dv "$app" 2>&1)"
  grep -q '^Signature=adhoc' <<<"$info" || fail "$label: the app isn't ad-hoc signed"
  local tmux="$res/bin/tmux"
  [[ -x "$tmux" ]] || fail "$label: no executable $tmux"
  codesign --verify --strict "$tmux" 2>&1 || fail "$label: bin/tmux has no valid signature"
  [[ "$(lipo -archs "$tmux")" == "$ARCH" ]] || fail "$label: bin/tmux isn't $ARCH"
  "$tmux" -V >/dev/null || fail "$label: bin/tmux doesn't run"
  local js
  for js in agentd.js runner.js mcp.js check.js; do
    [[ -f "$unpacked/$js" ]] || fail "$label: no $unpacked/$js"
  done
  [[ -x "$res/doctor.sh" ]] || fail "$label: no executable $res/doctor.sh (the user check, I7)"
  # The helpers are resources sealed by the app's signature: changing one must break it.
  grep -q 'app.asar.unpacked/out/main/agentd.js' "$app/Contents/_CodeSignature/CodeResources" ||
    fail "$label: app.asar.unpacked isn't in the signature's seal"
  [[ -z "$(xattr -p com.apple.quarantine "$app" 2>/dev/null)" ]] || echo "verify-package: note: $label is quarantined"
  echo "verify-package: $label OK"
}

check "$DIST/mac-$ARCH/HussHuss.app" "dir"

[[ -f "$ZIP" ]] || fail "no $ZIP"
work="$(mktemp -d /tmp/husshuss-verify.XXXXXX)"
mnt=""
cleanup() { [[ -n "$mnt" ]] && hdiutil detach -quiet "$mnt" 2>/dev/null; rm -rf "$work"; }
trap cleanup EXIT
ditto -x -k "$ZIP" "$work/zip"
check "$work/zip/HussHuss.app" "zip"

[[ -f "$DMG" ]] || fail "no $DMG"
hdiutil verify -quiet "$DMG" || fail "hdiutil verify failed on $DMG"
mnt="$work/dmg"
mkdir -p "$mnt"
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$mnt" "$DMG"
check "$mnt/HussHuss.app" "dmg"
[[ -L "$mnt/Applications" ]] || fail "dmg: no Applications link"
