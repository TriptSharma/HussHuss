#!/bin/bash
# Tests install.sh against a local release (I4): builds a release folder from what `npm run package` put
# in dist/, serves it with python3's http.server on 127.0.0.1, and installs into temporary folders only.
# It never touches /Applications, ~/Applications or a running HussHuss.
#
# Usage: scripts/test-install.sh [dist-folder]   (default: dist; needs HussHuss-<version>-mac-arm64.zip)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="${1:-$ROOT/dist}"
VERSION="$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")"
ZIP="HussHuss-$VERSION-mac-arm64.zip"
[[ -f "$DIST/$ZIP" ]] || { echo "test-install: no $DIST/$ZIP; run npm run package first" >&2; exit 1; }

WORK="$(mktemp -d /tmp/husshuss-test-install.XXXXXX)"
SERVER=""
FAKES=()
cleanup() {
  if [[ -n "$SERVER" ]]; then kill "$SERVER" 2>/dev/null || true; wait "$SERVER" 2>/dev/null || true; fi
  for pid in ${FAKES[@]+"${FAKES[@]}"}; do kill "$pid" 2>/dev/null || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT

# The release, as GitHub would serve it: the zip, SHA256SUMS and install.sh, plus a stand-in for the API.
REL="$WORK/release"
mkdir -p "$REL/good" "$REL/bad" "$REL/api"
cp "$DIST/$ZIP" "$REL/good/"
(cd "$REL/good" && shasum -a 256 "$ZIP" >SHA256SUMS)
cp "$ROOT/install.sh" "$REL/good/"
printf '{\n  "url": "…",\n  "tag_name": "v%s",\n  "name": "HussHuss %s"\n}\n' "$VERSION" "$VERSION" >"$REL/api/latest"
# A release whose zip doesn't match its SHA256SUMS.
cp "$REL/good/SHA256SUMS" "$REL/bad/"
{ cat "$DIST/$ZIP"; printf x; } >"$REL/bad/$ZIP"

PORT="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
python3 -I -m http.server "$PORT" --bind 127.0.0.1 --directory "$REL" >"$WORK/http.log" 2>&1 &
SERVER=$!
URL="http://127.0.0.1:$PORT"
for _ in $(seq 50); do curl -fs "$URL/api/latest" >/dev/null 2>&1 && break; sleep 0.1; done

pass=0
stop_fake() { local pid="${FAKES[${#FAKES[@]}-1]}"; kill "$pid"; wait "$pid" 2>/dev/null || true; }
ok() { echo "  ok: $*"; pass=$((pass + 1)); }
bad() { echo "  FAIL: $*" >&2; echo "--- output:" >&2; cat "$WORK/out" >&2; exit 1; }

# run <shell> <install dir> [args...]: install.sh from the local release, output in $WORK/out.
run() {
  local shell="$1" dir="$2"; shift 2
  HUSSHUSS_API_URL="$URL/api/latest" HUSSHUSS_BASE_URL="${BASE:-$URL/good}" HUSSHUSS_INSTALL_DIR="$dir" \
    "$shell" "$ROOT/install.sh" "$@" >"$WORK/out" 2>&1
}

check_installed() {
  local app="$1/HussHuss.app"
  [[ -d "$app" ]] || bad "no $app"
  codesign --verify --deep --strict "$app" 2>/dev/null || bad "$app's signature doesn't verify"
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" == "$VERSION" ]] || bad "wrong version"
  xattr -r -l "$app" 2>/dev/null | grep -q com.apple.quarantine && bad "$app has a quarantine attribute"
  [[ -z "$(find "$1" -maxdepth 1 -name '.husshuss-install.*')" ]] || bad "a staging folder is left in $1"
  return 0
}

for shell in /bin/bash /bin/zsh; do
  echo "== $shell"
  D="$WORK/apps-${shell##*/}"

  run "$shell" "$D" --dry-run || bad "dry run failed"
  grep -q "dry run" "$WORK/out" && [[ ! -e "$D/HussHuss.app" ]] || bad "dry run installed something"
  ok "--dry-run downloads and verifies, installs nothing"

  run "$shell" "$D" || bad "install failed"
  grep -q "looking up the latest release" "$WORK/out" || bad "didn't use the API"
  check_installed "$D"
  ok "fresh install of the latest release (via the API) into a folder that didn't exist"

  run "$shell" "$D" || bad "second run failed"
  grep -q "already installed" "$WORK/out" || bad "second run didn't notice the same version"
  ok "rerun is a no-op"

  touch "$D/HussHuss.app/marker"
  run "$shell" "$D" "v$VERSION" --force || bad "--force failed"
  [[ ! -e "$D/HussHuss.app/marker" ]] || bad "--force didn't replace the app"
  check_installed "$D"
  ok "--force with an explicit version (v-prefixed) replaces the copy"

  BASE="$URL/bad" run "$shell" "$D" --force && bad "a bad checksum was accepted"
  grep -q "SHA-256 of $ZIP is" "$WORK/out" || bad "no checksum message"
  check_installed "$D"
  ok "checksum mismatch refused, existing copy untouched"

  APP="$D/HussHuss.app"
  perl -e '$0 = shift; sleep 60' "$APP/Contents/MacOS/HussHuss" &
  FAKES+=($!)
  sleep 0.3
  run "$shell" "$D" --force && bad "replaced a running app"
  grep -q "HussHuss is running from" "$WORK/out" || bad "no running message"
  stop_fake
  check_installed "$D"
  ok "refuses while the app (window) runs from that copy"

  # agentd alone doesn't count: the new app replaces it, as it replaces any other build's agentd.
  perl -e '$0 = shift; sleep 60' "$APP/Contents/MacOS/HussHuss $APP/Contents/Resources/app.asar/out/main/agentd.js --tmux-config x" &
  FAKES+=($!)
  sleep 0.3
  run "$shell" "$D" --dry-run || bad "agentd alone blocked a dry run"
  touch "$APP/marker"
  run "$shell" "$D" || bad "agentd alone blocked the install"
  check_installed "$D"
  stop_fake
  ok "agentd running alone doesn't block replacing the copy"

  # Runners started from either app.asar or app.asar.unpacked.
  perl -e '$0 = shift; sleep 60' "$APP/Contents/MacOS/HussHuss $APP/Contents/Resources/app.asar/out/main/runner.js --hub x" &
  FAKES+=($!)
  perl -e '$0 = shift; sleep 60' "$APP/Contents/MacOS/HussHuss $APP/Contents/Resources/app.asar.unpacked/out/main/runner.js --hub x" &
  FAKES+=($!)
  sleep 0.3
  touch "$APP/marker"
  # The marker breaks the seal, so the run isn't an "already installed" no-op without --force.
  run "$shell" "$D" && bad "replaced a copy agents run from"
  grep -q "2 agent process(es) still run" "$WORK/out" || bad "no agents message, or a wrong count"
  run "$shell" "$D" --force || bad "--force with agents running failed"
  ls -d "$D"/.HussHuss-*.app >/dev/null 2>&1 || bad "old copy not kept for the running agents"
  ls "$D"/.HussHuss-*.app/marker >/dev/null 2>&1 || bad "the kept copy isn't the old one"
  stop_fake; unset 'FAKES[${#FAKES[@]}-1]'; stop_fake
  check_installed "$D"
  ok "agents running: refused without --force; with it, old copy kept beside the new one"
  rm -rf "$D"/.HussHuss-*.app
done

echo "== curl | bash, as users run it"
D="$WORK/apps-pipe"
curl -fsSL "$URL/good/install.sh" | HUSSHUSS_API_URL="$URL/api/latest" HUSSHUSS_BASE_URL="$URL/good" HUSSHUSS_INSTALL_DIR="$D" bash >"$WORK/out" 2>&1 ||
  bad "curl | bash failed"
check_installed "$D"
ok "curl … | bash"
curl -fsSL "$URL/good/install.sh" | HUSSHUSS_BASE_URL="$URL/good" HUSSHUSS_INSTALL_DIR="$WORK/apps-pipe2" bash -s -- "$VERSION" >"$WORK/out" 2>&1 ||
  bad "curl | bash -s -- VERSION failed"
grep -q "looking up" "$WORK/out" && bad "looked up the API although a version was given"
check_installed "$WORK/apps-pipe2"
ok "curl … | bash -s -- $VERSION skips the API"

echo "== refusals"
FAKEBIN="$WORK/fakebin"
mkdir -p "$FAKEBIN"
for os in Linux; do
  printf '#!/bin/sh\n[ "$1" = -s ] && echo %s || echo x86_64\n' "$os" >"$FAKEBIN/uname"
  chmod +x "$FAKEBIN/uname"
  PATH="$FAKEBIN:$PATH" run /bin/bash "$WORK/apps-linux" && bad "installed on $os"
  grep -q "Linux isn't supported yet" "$WORK/out" || bad "no Linux message"
done
ok "Linux: clear 'not supported yet'"
printf '#!/bin/sh\n[ "$1" = -s ] && echo Darwin || echo x86_64\n' >"$FAKEBIN/uname"
printf '#!/bin/sh\necho 0\n' >"$FAKEBIN/sysctl"
chmod +x "$FAKEBIN/sysctl"
PATH="$FAKEBIN:$PATH" run /bin/bash "$WORK/apps-intel" && bad "installed on Intel"
grep -q "Apple Silicon" "$WORK/out" || bad "no Intel message"
ok "Intel Mac: clear refusal"
run /bin/bash "$WORK/apps-x" --bogus && bad "accepted --bogus"
ok "unknown option refused"
HUSSHUSS_API_URL="$URL/api/missing" HUSSHUSS_INSTALL_DIR="$WORK/apps-x" /bin/bash "$ROOT/install.sh" >"$WORK/out" 2>&1 && bad "no release, yet it succeeded"
grep -q "couldn't find the latest release" "$WORK/out" || bad "no message when the API fails"
ok "API failure: clear message"

echo "test-install: all $pass checks passed"
