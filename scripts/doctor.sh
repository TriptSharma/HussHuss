#!/bin/zsh
# The user check (I7): is HussHuss ready to start a chat on this Mac? The same checklist as the app's setup screen
# (HussHuss › Setup…), from a terminal: tmux (the copy bundled with the app), git, Claude Code, Codex and Antigravity, and whether
# each CLI is signed in (for Antigravity: whether a Gemini API key is stored). Also checks the app itself: where it is, its signature, and macOS's quarantine flag.
# Safe to run more than once: it installs nothing and changes no setting.
#
# Usage: doctor.sh [--app <path to HussHuss.app>] [--source] [--local] [--json]
#   --app     the copy to check (default: the one this script is in, else /Applications, else ~/Applications)
#   --source  check the development build in this checkout (out/, after `npm run build`) instead of an installed app
#   --local   run the checks here even if HussHuss is running (default: ask its helper, agentd, as the setup screen does)
#   --json    print the result as JSON (for bug reports and scripts)
# Exits 0 when HussHuss is ready, 1 when something needs fixing, 2 when the check couldn't run.
#
# How: the checks are agentd's own code (src/agentd/check.ts), run on the app's built-in Node (ELECTRON_RUN_AS_NODE=1).
# If HussHuss's agentd is running, they ask it for its `doctor` checklist over its socket; otherwise they run the same
# code in this process, with the tool paths you set in HussHuss.
# This script also ships inside the app: HussHuss.app/Contents/Resources/doctor.sh.

set -u
SELF="${0:A}"
app="${HUSSHUSS_APP:-}" source_build=0 json=0
args=()
while (( $# )); do
  case "$1" in
    --app) [[ $# -ge 2 ]] || { echo "doctor: --app needs a path" >&2; exit 2; }; app="$2"; shift ;;
    --source) source_build=1 ;;
    --local) args+=(--local) ;;
    --json) json=1; args+=(--json) ;;
    -h|--help) sed -n '2,17p' "$SELF" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "doctor: unknown option $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { (( json )) || print -r -- "$*"; }
mark() {  # $1 = PASS|FAIL|WARN, rest = text
  (( json )) && return
  local c=32; [[ $1 == FAIL ]] && c=31; [[ $1 == WARN ]] && c=33
  if [[ -t 1 ]]; then printf '  \e[%sm%s\e[0m  %s\n' "$c" "$1" "${*:2}"; else printf '  %s  %s\n' "$1" "${*:2}"; fi
}

# The development build in a source checkout: Electron from node_modules, the system's tmux (no bundled copy).
if (( source_build )); then
  root="${SELF:h:h}"
  electron="$root/node_modules/.bin/electron"  # downloads Electron on its first run
  script="$root/out/main/check.js"
  [[ -x "$electron" ]] || { echo "doctor: no Electron in $root/node_modules. Run: npm ci" >&2; exit 2; }
  [[ -f "$script" ]] || { echo "doctor: no $script. Run: npm run build" >&2; exit 2; }
  say "HussHuss development build in $root (tmux: the one on your PATH, not a bundled copy)"
  ELECTRON_RUN_AS_NODE=1 "$electron" "$script" --tmux-config "$root/config/tmux.conf" "${args[@]}"
  exit $?
fi

# Which copy of the app: --app, the one this script ships in, then the places install.sh uses.
if [[ -z "$app" ]]; then
  if [[ "$SELF" == */Contents/Resources/doctor.sh ]]; then app="${SELF:h:h:h}"
  elif [[ -d /Applications/HussHuss.app ]]; then app=/Applications/HussHuss.app
  elif [[ -d "$HOME/Applications/HussHuss.app" ]]; then app="$HOME/Applications/HussHuss.app"
  fi
fi
if [[ -z "$app" || ! -d "$app" ]]; then
  echo "doctor: HussHuss.app isn't in /Applications or ~/Applications${app:+ (nor at $app)}. Install it (see the README), or pass --app <path>." >&2
  exit 2
fi
app="${app:A}"
res="$app/Contents/Resources"
exe="$app/Contents/MacOS/HussHuss"
# The helpers are unpacked beside app.asar (electron-builder.yml asarUnpack), so the script is a real file.
script="$res/app.asar.unpacked/out/main/check.js"
[[ -f "$script" ]] || script="$res/app.asar/out/main/check.js"

failed=0
say "HussHuss.app"
version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" 2>/dev/null)"
case "$app" in
  /Applications/*|"$HOME"/Applications/*) mark PASS "Location: $app (version ${version:-unknown})" ;;
  */AppTranslocation/*) mark WARN "Location: $app is a translocated (read-only, temporary) copy. Move HussHuss.app to Applications." ;;
  *) mark WARN "Location: $app (version ${version:-unknown}) isn't in Applications. It works, but the setup screen offers to move it there." ;;
esac
if codesign --verify --deep --strict "$app" 2>/dev/null; then
  mark PASS "Signature: intact (ad-hoc signed; not notarized, see the README)"
else
  mark FAIL "Signature: broken, so macOS says the app \"is damaged\". Reinstall it: curl -fsSL …/install.sh | bash -s -- --force"
  failed=1
fi
if [[ -n "$(xattr -p com.apple.quarantine "$app" 2>/dev/null)" ]]; then
  mark WARN "Quarantine: set (downloaded with a browser), so macOS asks before the first launch. Open it once with System Settings › Privacy & Security › Open Anyway, or run: xattr -dr com.apple.quarantine '$app'"
else
  mark PASS "Quarantine: not set"
fi
say ""

say "Setup checks"
ELECTRON_RUN_AS_NODE=1 "$exe" "$script" --bundled-tmux "$res/bin/tmux" --tmux-config "$res/tmux.conf" "${args[@]}"
code=$?
if (( code == 2 )) && [[ ! -f "$res/app.asar.unpacked/out/main/check.js" ]]; then
  echo "doctor: this copy of HussHuss ($version) is older than this check. Update it, or use HussHuss › Setup… in the app." >&2
fi
(( code == 0 && failed )) && code=1
exit $code
