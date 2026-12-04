#!/usr/bin/env python3
"""Spike T04: agent-runner. Runs inside a tmux pane, owns the CLI's stdio, shows a readable transcript.

  python3 -I runner.py --id <agent> --inbox <fifo> --events <jsonl> -- <cli args...>

--inbox  : FIFO standing in for the agentd socket (app -> runner). JSON lines:
           {"type":"user","text":...} or {"type":"answer","request_id":...,"allow":true|false,"message":...}
--events : JSONL file standing in for the agentd socket (runner -> app).

Keyboard (raw mode, so there is no 1024-byte terminal line limit):
  Enter sends · Backspace edits · Ctrl-U clears the line · Ctrl-C interrupts the running turn
  Pastes use bracketed paste: a pasted block (newlines included) becomes part of one message
  and shows as "[pasted N chars, L lines]".  y / n + Enter answer an open permission prompt.
Throwaway code.
"""
import argparse, atexit, codecs, hashlib, json, os, shutil, signal, subprocess, sys, termios, threading, uuid

ap = argparse.ArgumentParser()
ap.add_argument("--id", required=True); ap.add_argument("--inbox", required=True); ap.add_argument("--events", required=True)
ap.add_argument("cmd", nargs=argparse.REMAINDER)
args = ap.parse_args()
cmd = args.cmd[1:] if args.cmd and args.cmd[0] == "--" else args.cmd

DIM, BOLD, CYAN, YEL, GRN, RED, RST = "\x1b[2m", "\x1b[1m", "\x1b[36m", "\x1b[33m", "\x1b[32m", "\x1b[31m", "\x1b[0m"
PASTE_START, PASTE_END = "\x1b[200~", "\x1b[201~"
stdin_lock, pending_lock = threading.Lock(), threading.Lock()
pending = {}             # request_id -> open permission request
events = open(args.events, "a")
state = {"in_text": False, "turn_running": False}


def emit(_event, **data):
    events.write(json.dumps({"agent": args.id, "event": _event, **data}) + "\n"); events.flush()


def sha(text):
    return hashlib.sha1(text.encode()).hexdigest()[:12]


# ── Screen: agent output above, the input line drawn by us at the bottom ──────────────────────
class Screen:
    def __init__(self):
        self.lock = threading.RLock()
        self.mid_line = False      # an agent line is still streaming; don't draw the prompt yet
        self.editor = None

    def write(self, s, end="\n"):
        with self.lock:
            if not self.mid_line:
                sys.stdout.write("\r\x1b[K")              # remove the input line before printing
            sys.stdout.write(s + end)                    # OPOST stays on, so the tty still turns \n into \r\n
            self.mid_line = not (s + end).endswith("\n")
            if not self.mid_line:
                self._prompt()
            sys.stdout.flush()

    def _prompt(self):
        shown = self.editor.display() if self.editor else ""
        room = max(10, shutil.get_terminal_size().columns - 4)
        if len(shown) > room:
            shown = "…" + shown[-(room - 1):]
        sys.stdout.write(f"{DIM}›{RST} {shown}")

    def redraw(self):
        with self.lock:
            if not self.mid_line:
                sys.stdout.write("\r\x1b[K"); self._prompt(); sys.stdout.flush()


screen = Screen()


# ── Line editor fed with raw bytes ─────────────────────────────────────────────────────────────
def partial_suffix(text, marker):
    """Length of the longest end of `text` that could be the start of `marker`."""
    for n in range(min(len(marker) - 1, len(text)), 0, -1):
        if marker.startswith(text[-n:]):
            return n
    return 0


class LineEditor:
    def __init__(self, on_submit, on_interrupt):
        self.segments = []          # [kind, text]; kind is "typed" or "paste"
        self.pending = ""           # an escape sequence split across reads
        self.in_paste, self.paste_buf = False, []
        self.on_submit, self.on_interrupt = on_submit, on_interrupt
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")

    def text(self):
        return "".join(t for _, t in self.segments)

    def display(self):
        out = []
        for kind, t in self.segments:
            if kind == "paste":
                lines = t.count("\n") + 1
                out.append(f"[pasted {len(t)} chars{f', {lines} lines' if lines > 1 else ''}]")
            else:
                out.append(t)
        return "".join(out)

    def _add(self, kind, t):
        if kind == "typed" and self.segments and self.segments[-1][0] == "typed":
            self.segments[-1][1] += t
        else:
            self.segments.append([kind, t])

    def _backspace(self):
        if not self.segments:
            return
        kind, t = self.segments[-1]
        if kind == "paste" or len(t) <= 1:
            self.segments.pop()             # a paste is removed as one unit
        else:
            self.segments[-1][1] = t[:-1]

    def _submit(self):
        text, shown = self.text(), self.display()
        self.segments = []
        if text.strip():
            self.on_submit(text, shown)

    def feed(self, data):
        s = self.pending + self.decoder.decode(data)
        self.pending, i = "", 0
        while i < len(s):
            if self.in_paste:
                j = s.find(PASTE_END, i)
                if j < 0:
                    keep = partial_suffix(s[i:], PASTE_END)
                    self.paste_buf.append(s[i:len(s) - keep])
                    self.pending = s[len(s) - keep:] if keep else ""
                    break
                self.paste_buf.append(s[i:j]); i = j + len(PASTE_END)
                pasted = "".join(self.paste_buf).replace("\r\n", "\n").replace("\r", "\n")
                self.paste_buf, self.in_paste = [], False
                if pasted:
                    self._add("paste", pasted)
                continue
            c = s[i]
            if c == "\x1b":
                rest = s[i:]
                if rest.startswith(PASTE_START):
                    self.in_paste = True; i += len(PASTE_START); continue
                if len(rest) < len(PASTE_START) and PASTE_START.startswith(rest):
                    self.pending = rest; break            # wait for the rest of the sequence
                if rest.startswith("\x1b["):              # arrows, function keys: ignore
                    k = i + 2
                    while k < len(s) and not ("\x40" <= s[k] <= "\x7e"):
                        k += 1
                    if k >= len(s):
                        self.pending = rest; break
                    i = k + 1; continue
                i += 2; continue                           # ESC + one key (e.g. Alt combos)
            if c in "\r\n":
                self._submit()
            elif c in "\x7f\x08":
                self._backspace()
            elif c == "\x03":
                self.on_interrupt()
            elif c == "\x15":
                self.segments = []
            elif c >= " ":
                self._add("typed", c)
            i += 1
        screen.redraw()


# ── The agent CLI ──────────────────────────────────────────────────────────────────────────────
proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(args.events + ".stderr", "a"),
                        text=True, bufsize=1)


def to_cli(obj):
    with stdin_lock:
        proc.stdin.write(json.dumps(obj) + "\n"); proc.stdin.flush()


def end_text():
    if state["in_text"]:
        screen.write(""); state["in_text"] = False


def send_user(text, source, shown=None):
    end_text()
    shown = text if shown is None else shown
    if len(shown) > 200:
        shown = shown[:120] + f"… [{len(text)} chars]"
    screen.write(f"{BOLD}› {source}:{RST} {shown}")
    emit("user_message", source=source, length=len(text), lines=text.count("\n") + 1, sha1=sha(text))
    state["turn_running"] = True
    to_cli({"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": None, "session_id": ""})


def answer(rid, allow, message="", source="app"):
    with pending_lock:
        req = pending.pop(rid, None)
    if req is None:
        return False  # already answered from the other side
    resp = {"behavior": "allow", "updatedInput": req.get("input", {})} if allow else {"behavior": "deny", "message": message or "Denied by the user."}
    to_cli({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": resp}})
    screen.write(f"  {GRN if allow else RED}{'allowed' if allow else 'denied'}{RST} {DIM}(answered in {source}){RST}")
    emit("request_answered", request_id=rid, allow=allow, source=source)
    return True


def interrupt():
    if state["turn_running"]:
        end_text(); screen.write(f"  {YEL}^C interrupting…{RST}")
        to_cli({"type": "control_request", "request_id": "int-" + uuid.uuid4().hex[:8], "request": {"subtype": "interrupt"}})
        emit("interrupt_sent")
    elif screen.editor:
        screen.editor.segments = []


def render(ev):
    t = ev.get("type")
    if t == "system" and ev.get("subtype") == "init":
        emit("session_started", session_id=ev.get("session_id"))
    elif t == "stream_event":
        e = ev["event"]
        if e.get("type") == "content_block_delta" and e["delta"].get("type") == "text_delta":
            if not state["in_text"]:
                screen.write(f"{CYAN}●{RST} ", end=""); state["in_text"] = True
            screen.write(e["delta"]["text"], end="")
            emit("text_delta", chars=len(e["delta"]["text"]))
    elif t == "assistant":
        for b in ev["message"].get("content", []):
            if b["type"] == "tool_use":
                end_text()
                arg = b["input"].get("file_path") or b["input"].get("command") or json.dumps(b["input"])[:60]
                screen.write(f"  {DIM}⎿{RST} {b['name']:<6} {os.path.basename(str(arg)) if 'file_path' in b['input'] else arg}")
                emit("tool_call", name=b["name"])
    elif t == "user":
        content = ev["message"].get("content")
        for b in content if isinstance(content, list) else []:
            if b.get("type") == "tool_result" and b.get("is_error"):
                screen.write(f"    {RED}✗ {str(b.get('content'))[:80]}{RST}")
    elif t == "control_request" and ev["request"].get("subtype") == "can_use_tool":
        end_text()
        req, rid = ev["request"], ev["request_id"]
        with pending_lock:
            pending[rid] = req
        detail = req["input"].get("command") or req["input"].get("file_path") or json.dumps(req["input"])[:80]
        screen.write(f"{YEL}? Permission:{RST} {req['tool_name']} {os.path.basename(str(detail)) if 'file_path' in req['input'] else detail}")
        screen.write(f"  {DIM}[y] allow  [n] deny + Enter   (or answer in the app){RST}")
        emit("request", request_id=rid, kind="permission", tool=req["tool_name"])
    elif t == "result":
        end_text(); state["turn_running"] = False
        screen.write(f"{DIM}── turn finished ({ev.get('subtype')}){RST}")
        emit("turn_finished", subtype=ev.get("subtype"), result=ev.get("result"))


def on_submit(text, shown):
    with pending_lock:
        open_ids = list(pending)
    if open_ids and text.strip().lower() in ("y", "n"):
        answer(open_ids[0], text.strip().lower() == "y", source="pane")
    else:
        send_user(text, "you (pane)", shown)


# ── Threads ────────────────────────────────────────────────────────────────────────────────────
def read_cli():
    for line in proc.stdout:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        render(ev)
    end_text(); screen.write(f"{RED}agent process exited ({proc.wait()}){RST}"); emit("exited", code=proc.returncode)


def read_keyboard():
    fd = sys.stdin.fileno()
    while True:
        data = os.read(fd, 65536)
        if not data:
            break
        emit("keyboard_bytes", n=len(data))
        screen.editor.feed(data)


def read_inbox():
    while True:
        with open(args.inbox) as f:   # reopen after each writer closes
            for line in f:
                msg = json.loads(line)
                if msg["type"] == "user":
                    send_user(msg["text"], msg.get("source", "app"))
                elif msg["type"] == "answer":
                    answer(msg["request_id"], msg["allow"], msg.get("message", ""), source="app")


def raw_terminal():
    """Non-canonical input: no line-length limit, no kernel echo, Ctrl-C as a byte. Output keeps \\n -> \\r\\n."""
    fd = sys.stdin.fileno()
    saved = termios.tcgetattr(fd)

    def restore(*_):
        try:
            termios.tcsetattr(fd, termios.TCSADRAIN, saved); sys.stdout.write("\x1b[?2004l\r\n"); sys.stdout.flush()
        except Exception:
            pass

    mode = termios.tcgetattr(fd)
    mode[0] &= ~(termios.ICRNL | termios.IXON | termios.BRKINT | termios.INPCK | termios.ISTRIP)
    mode[3] &= ~(termios.ICANON | termios.ECHO | termios.ISIG | termios.IEXTEN)
    mode[6][termios.VMIN], mode[6][termios.VTIME] = 1, 0
    termios.tcsetattr(fd, termios.TCSAFLUSH, mode)
    sys.stdout.write("\x1b[?2004h")       # ask the terminal (tmux) for bracketed paste
    atexit.register(restore)
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, lambda *_: (restore(), os._exit(0)))


raw_terminal()
screen.editor = LineEditor(on_submit, interrupt)
screen.write(f"{DIM}─ {args.id} · {os.path.basename(cmd[0]) if cmd else '?'} ─{RST}")
for fn in (read_cli, read_keyboard, read_inbox):
    threading.Thread(target=fn, daemon=True).start()
emit("runner_started", pid=os.getpid(), cli_pid=proc.pid)
proc.wait(); threading.Event().wait(1)
