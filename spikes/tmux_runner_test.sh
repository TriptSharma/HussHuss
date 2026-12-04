#!/bin/bash
# Spike T04: Claude Code inside tmux through runner.py. Throwaway.
# Usage: spikes/tmux_runner_test.sh <sandbox-dir>
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$HERE/.."
WORK="$1"; mkdir -p "$WORK"; OUT="$HERE/out"; mkdir -p "$OUT"
S=husshuss-spike; PY="$(command -v python3)"
IN="$OUT/inbox.fifo"; EV="$OUT/runner-events.jsonl"; rm -f "$IN" "$EV"; mkfifo "$IN"; : > "$EV"
clean() { env -i HOME="$HOME" USER="$USER" LOGNAME="${LOGNAME:-$USER}" PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 TERM=xterm-256color SHELL=/bin/zsh "$@"; }
t() { clean tmux -L "$S" "$@"; }
wait_for() {  # wait_for <regex> [count]
  for i in $(seq 1 600); do [ "$(grep -cE "$1" "$EV")" -ge "${2:-1}" ] && return 0; sleep 0.25; done
  echo "TIMEOUT waiting for $1"; return 1; }
step() { echo; echo "## $*"; }

t kill-server 2>/dev/null
CLAUDE="claude -p --output-format stream-json --input-format stream-json --verbose --include-partial-messages --model haiku --setting-sources project --strict-mcp-config --permission-mode manual --permission-prompt-tool stdio"
# Paths contain spaces ("Application Support"), so every word is shell-quoted for tmux.
RUNNER_CMD="$(printf '%q ' "$PY" -I "$HERE/runner.py" --id main --inbox "$IN" --events "$EV" --) $CLAUDE"
t -f "$ROOT/config/tmux.conf" new-session -d -s spike -n main -x 110 -y 45 -c "$WORK" "$RUNNER_CMD"
# Writing to a FIFO blocks until the runner opens it, so give up after 10s if the runner died.
to_inbox() { ( printf '%s\n' "$1" > "$IN" ) & local w=$!; for i in $(seq 1 40); do kill -0 $w 2>/dev/null || return 0; sleep 0.25; done; kill $w; echo "inbox write timed out (runner dead?)"; t capture-pane -p -t spike:main | grep -v '^$' | tail -5; t kill-server; exit 1; }

step "1. Message from the app (inbox) that needs a permission"
to_inbox '{"type":"user","text":"Use the Write tool to create note.txt containing hi. Then say DONE."}'
wait_for '"event": "request"' && echo "permission request reached the runner"

step "2. Answer it from the keyboard in the pane"
t send-keys -t spike:main "y" Enter
wait_for '"event": "turn_finished"' 1 && echo "turn finished; files: $(ls "$WORK")"

step "3. Message typed in the pane"
t send-keys -t spike:main "Reply with exactly TYPED_OK" Enter
wait_for '"event": "turn_finished"' 2 && echo "turn 2 finished"

step "4. 3000-char input: inbox vs. pasted into the pane"
PAD=$(printf 'x%.0s' $(seq 1 3000))
to_inbox "$(printf '{"type":"user","text":"Reply with exactly LONG_OK. Padding: %s"}' "$PAD")"
wait_for '"event": "turn_finished"' 3
printf 'Reply with exactly PASTE_OK. Padding: %s' "$PAD" > "$OUT/paste.txt"
t load-buffer -b big "$OUT/paste.txt"; t paste-buffer -b big -t spike:main; t send-keys -t spike:main Enter
wait_for '"source": "you \(pane\)", "length": [0-9]{4}' && echo "long pane paste delivered"
echo "user_message lengths: $(grep -oE '"event": "user_message", "source": "[^"]+", "length": [0-9]+' "$EV" | sed -E 's/.*"source": "([^"]+)", "length": ([0-9]+)/\1=\2/' | tr '\n' ' ')"
wait_for '"event": "turn_finished"' 4 || true

step "5. What an attached terminal shows"
t capture-pane -p -t spike:main -S -60 | sed -E 's/x{40,}/xxx…/g' | grep -v '^$'

t kill-server
