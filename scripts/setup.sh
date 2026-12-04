#!/bin/zsh
# Environment check for HussHuss. Safe to run more than once.
# Usage: scripts/setup.sh [--install]
#   --install  offer to install missing tools with Homebrew (asks before each install)
# Env: APP_NAME (default: husshuss) sets the dedicated tmux socket name.

set -u
APP_NAME="${APP_NAME:-husshuss}"
SCRIPT_DIR="${0:A:h}"
ROOT="${SCRIPT_DIR:h}"
TMUX_CONF="$SCRIPT_DIR/../config/tmux.conf"
MIN_TMUX="3.2"
OFFER_INSTALL=0; [[ "${1:-}" == "--install" ]] && OFFER_INSTALL=1

# Agents are launched by a background helper with a clean environment, not from
# this shell. Run CLI checks the same way so inherited variables can't hide problems.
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
  [[ -t 0 ]] || { info "Not interactive, skipping install. Fix: brew $*"; return 1; }
  read -q "?        Install $what with 'brew $*'? [y/N] " || { echo; return 1; }
  echo; brew "$@"
}

version_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" == "$2" ]]; }

echo "Environment check (APP_NAME=$APP_NAME)"

echo "\ntmux"
if ! command -v tmux >/dev/null; then
  fail "tmux not installed"; offer_install tmux install tmux
fi
if command -v tmux >/dev/null; then
  v=$(tmux -V | awk '{print $2}' | tr -cd '0-9.')
  if version_ge "$v" "$MIN_TMUX"; then pass "tmux $v (need $MIN_TMUX+)"; else fail "tmux $v is older than $MIN_TMUX"; offer_install tmux upgrade tmux; fi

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

echo "\nAgent CLIs (checked in a clean environment)"
if clean sh -c 'command -v claude' >/dev/null; then
  pass "claude $(clean claude --version 2>/dev/null | awk '{print $1}')"
  if clean claude auth status 2>/dev/null | grep -q '"loggedIn": *true'; then pass "claude signed in"
  else fail "claude not signed in"; info "Fix: run 'claude' and sign in"; fi
else
  fail "claude not installed"; offer_install "Claude Code" install --cask claude-code
fi
if clean sh -c 'command -v codex' >/dev/null; then
  pass "codex $(clean codex --version 2>/dev/null | awk '{print $2}')"
  if clean codex login status 2>&1 | grep -qi 'logged in'; then pass "codex signed in"
  else fail "codex not signed in"; info "Fix: run 'codex login'"; fi
else
  fail "codex not installed"; offer_install Codex install --cask codex
fi

echo "\nBuild tools"
command -v git >/dev/null && pass "$(git --version)" || fail "git not installed"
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

echo
if (( fails == 0 )); then echo "All checks passed."; else echo "$fails check(s) failed."; fi
exit $(( fails > 0 ))
