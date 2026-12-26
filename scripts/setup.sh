#!/bin/zsh
# The developer check (I7): can this checkout build, test and run HussHuss? Safe to run more than once. `npm run setup` runs it.
# Usage: scripts/setup.sh [--install]
#   --install  offer to install missing tools with Homebrew (asks before each install)
# Env: APP_NAME (default: husshuss) sets the name of the throwaway tmux socket for the self-test.
#
# Checks Node and npm (package.json's devEngines), the project's dependencies, git and the Command Line Tools,
# and Homebrew's tmux, which `npm run dev` and the tmux tests use (the packaged app brings its own, I3). Then it
# runs the user check on the development build: scripts/doctor.sh --source (Claude Code, Codex, Antigravity and their sign-in).
# Users of the installed app want scripts/doctor.sh (npm run doctor), or HussHuss › Setup… in the app.

set -u
APP_NAME="${APP_NAME:-husshuss}"
SCRIPT_DIR="${0:A:h}"
ROOT="${SCRIPT_DIR:h}"
TMUX_CONF="$ROOT/config/tmux.conf"
MIN_TMUX="3.2"
OFFER_INSTALL=0; [[ "${1:-}" == "--install" ]] && OFFER_INSTALL=1

# The tools are checked in a clean environment, the way agentd and its agents run them, so variables inherited
# from this shell can't hide problems.
CLEAN_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
clean() { env -i HOME="$HOME" USER="$USER" LOGNAME="${LOGNAME:-$USER}" PATH="$CLEAN_PATH" \
  LANG="${LANG:-en_US.UTF-8}" TERM="xterm-256color" SHELL="/bin/zsh" "$@"; }

fails=0
pass() { printf '  \e[32mPASS\e[0m  %s\n' "$1"; }
fail() { printf '  \e[31mFAIL\e[0m  %s\n' "$1"; fails=$((fails+1)); }
info() { printf '        %s\n' "$1"; }

offer_install() {  # $1 = description, rest = brew args
  local what="$1"; shift
  (( OFFER_INSTALL )) || { info "Fix: brew $*   (or rerun with --install)"; return 1; }
  command -v brew >/dev/null || { info "Homebrew isn't installed (https://brew.sh). Fix: brew $*"; return 1; }
  [[ -t 0 ]] || { info "Not interactive, skipping install. Fix: brew $*"; return 1; }
  read -q "?        Install $what with 'brew $*'? [y/N] " || { echo; return 1; }
  echo; brew "$@"
}

version_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" == "$2" ]]; }

echo "Developer check (APP_NAME=$APP_NAME)"

echo "\nNode and the project"
# Node 24 or 26+, matching devEngines in package.json: the build tools reject 25, an odd, short-lived release.
# The app itself runs on the Node inside Electron, so users never need Node installed.
if clean sh -c 'command -v node' >/dev/null; then
  v=$(clean node --version | tr -d v); major=${v%%.*}
  if (( major == 24 || major >= 26 )); then pass "node $v (need 24 or 26+)"
  else fail "node $v is not supported (need 24 or 26+)"; offer_install node upgrade node; fi
  v=$(clean npm --version)
  version_ge "$v" "11" && pass "npm $v (need 11+)" || fail "npm $v is older than 11"
else
  fail "node not installed"; offer_install node install node
fi
if [[ -d "$ROOT/node_modules" ]] && (cd "$ROOT" && clean npm ls --depth=0 >/dev/null 2>&1); then
  pass "project dependencies installed and match package-lock.json"
else
  fail "project dependencies missing or out of date"; info "Fix: npm ci"
fi

echo "\ngit and the Command Line Tools"
# /usr/bin/git is a placeholder until the Command Line Tools are installed; `xcode-select -p` checks without opening the installer.
if xcode-select -p >/dev/null 2>&1; then
  pass "Command Line Tools: $(xcode-select -p) (git, and the compiler scripts/build-tmux.sh uses)"
  pass "$(git --version)"
else
  fail "Command Line Tools not installed (git, and the compiler scripts/build-tmux.sh uses)"; info "Fix: xcode-select --install"
fi

echo "\ntmux (Homebrew's, for npm run dev and the tests; the packaged app bundles its own)"
if ! clean sh -c 'command -v tmux' >/dev/null; then
  fail "tmux not installed"; offer_install tmux install tmux
fi
if clean sh -c 'command -v tmux' >/dev/null; then
  tmux_bin=$(clean sh -c 'command -v tmux')
  v=$(clean tmux -V | awk '{print $2}' | tr -cd '0-9.')
  if version_ge "$v" "$MIN_TMUX"; then pass "tmux $v at $tmux_bin (need $MIN_TMUX+)"; else fail "tmux $v is older than $MIN_TMUX"; offer_install tmux upgrade tmux; fi

  [[ -f "$TMUX_CONF" ]] && pass "app tmux config: ${TMUX_CONF:A}" || fail "missing $TMUX_CONF"

  # Self-test on a throwaway socket so a running app server is never touched.
  S="$APP_NAME-selftest"
  clean tmux -L "$S" kill-server 2>/dev/null
  if clean tmux -L "$S" -f "$TMUX_CONF" new-session -d -s t -x 120 -y 30 2>/dev/null; then
    clean tmux -L "$S" send-keys -t t 'echo selftest-ok' Enter
    ok=0; for i in {1..25}; do clean tmux -L "$S" capture-pane -p -t t | grep -q '^selftest-ok$' && { ok=1; break; }; sleep 0.2; done
    (( ok )) && pass "dedicated tmux server: start, send, read" || fail "dedicated tmux server: output not read back"
    clean tmux -L "$S" kill-server && pass "dedicated tmux server: kill" || fail "dedicated tmux server: kill failed"
  else
    fail "could not start a dedicated tmux server"
  fi
fi

echo "\nUser check on the development build (scripts/doctor.sh --source)"
if [[ -f "$ROOT/out/main/check.js" && -d "$ROOT/node_modules" ]]; then
  "$SCRIPT_DIR/doctor.sh" --source | sed 's/^/  /'
  (( ${pipestatus[1]} == 0 )) || fail "the user check found problems (above)"
else
  info "Skipped: build first (npm ci && npm run build), then run: scripts/doctor.sh --source"
fi

echo
if (( fails == 0 )); then echo "All checks passed."; else echo "$fails check(s) failed."; fi
exit $(( fails > 0 ))
