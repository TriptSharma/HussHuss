#!/usr/bin/env python3
"""Spike: keyboard input through the agent-runner's tmux pane, checked byte for byte.

  python3 -I paste_test.py          # runner + fake_cli.py: typing, UTF-8, pastes, Ctrl-C, inbox
  python3 -I paste_test.py --real   # also one long multi-line paste to Claude Code (haiku)

Each case sends text into the pane, then compares the SHA-1 the runner reports sending
(user_message event) and the one the CLI reports receiving with the SHA-1 of what was sent.
Throwaway code.
"""
import errno, hashlib, json, os, shlex, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "out", "paste")
CONF = os.path.join(HERE, "..", "config", "tmux.conf")
SOCK = "husshuss-paste"
ENV = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME") if k in os.environ}
ENV.update(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", LANG="en_US.UTF-8",
           TERM="xterm-256color", SHELL="/bin/zsh")
CLAUDE = ["claude", "-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
          "--include-partial-messages", "--model", "haiku", "--setting-sources", "project", "--strict-mcp-config",
          "--permission-mode", "manual", "--permission-prompt-tool", "stdio"]


def tmux(*a, stdin=None):
    return subprocess.run(["tmux", "-L", SOCK, *a], input=stdin, capture_output=True, text=True, env=ENV, check=True).stdout


def sha(text):
    return hashlib.sha1(text.encode()).hexdigest()[:12]


class Pane:
    def __init__(self, name, cli):
        self.name, self.events = name, os.path.join(OUT, f"{name}.jsonl")
        self.inbox = os.path.join(OUT, f"{name}.fifo")
        for p in (self.events, self.inbox, self.events + ".stderr"):
            if os.path.exists(p):
                os.unlink(p)  # files this script made on an earlier run
        os.mkfifo(self.inbox)
        runner = [sys.executable, "-I", os.path.join(HERE, "runner.py"), "--id", name, "--inbox", self.inbox,
                  "--events", self.events, "--", *cli]
        cmd = shlex.join(runner)  # paths contain spaces ("Application Support")
        if self._server_up():
            tmux("new-window", "-d", "-t", "t", "-n", name, cmd)
        else:
            tmux("-f", CONF, "new-session", "-d", "-s", "t", "-n", name, "-x", "160", "-y", "45", cmd)
        self.target = f"t:{name}"
        self.wait(lambda e: e["event"] == "runner_started", "runner_started", timeout=10)

    @staticmethod
    def _server_up():
        return subprocess.run(["tmux", "-L", SOCK, "list-sessions"], capture_output=True, env=ENV).returncode == 0

    def read(self):
        if not os.path.exists(self.events):
            return []
        with open(self.events) as f:
            return [json.loads(l) for l in f if l.strip()]

    def wait(self, pred, what, timeout=15, start=0):
        end = time.time() + timeout
        while time.time() < end:
            for e in self.read()[start:]:
                if pred(e):
                    return e
            time.sleep(0.05)
        raise TimeoutError(f"{self.name}: no {what} within {timeout}s")

    def keys(self, *k):
        tmux("send-keys", "-t", self.target, *k)

    def literal(self, text):
        tmux("send-keys", "-t", self.target, "-l", text)

    def paste(self, text, bracketed=True):
        tmux("load-buffer", "-b", "p", "-", stdin=text)
        tmux("paste-buffer", "-b", "p", "-d", *(["-p"] if bracketed else []), "-t", self.target)

    def to_inbox(self, obj, timeout=5):
        end = time.time() + timeout
        while True:  # O_NONBLOCK: fail fast instead of hanging if the runner is gone
            try:
                fd = os.open(self.inbox, os.O_WRONLY | os.O_NONBLOCK); break
            except OSError as e:
                if e.errno != errno.ENXIO or time.time() > end:
                    raise
                time.sleep(0.05)
        os.set_blocking(fd, True)
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps(obj) + "\n")

    def capture(self):
        return tmux("capture-pane", "-p", "-J", "-S", "-", "-t", self.target)


results = []


def check(pane, label, expected, action, turn_timeout=20, expect_result=None):
    start = len(pane.read())
    try:
        action()
        msg = pane.wait(lambda e: e["event"] == "user_message", "user_message", start=start)
        done = pane.wait(lambda e: e["event"] == "turn_finished", "turn_finished", timeout=turn_timeout, start=start)
        got = (done.get("result") or "")
        ok = msg["sha1"] == sha(expected) and (expect_result or sha(expected)) in got
        detail = f"sent {msg['length']} chars/{msg['lines']} lines, CLI said: {got[:90]!r}"
    except Exception as e:
        ok, detail = False, f"{type(e).__name__}: {e}"
    results.append((label, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {label:<44} {detail}", flush=True)
    return ok


def fake_cases():
    p = Pane("fake", [sys.executable, "-I", os.path.join(HERE, "fake_cli.py")])
    long1 = "".join(f"word{i:04d} " for i in range(330))[:3000]
    multi = "\n".join(f"line {i:02d}: " + "abcdefghij" * 7 for i in range(1, 51))
    huge = "\n".join(f"{i:05d} " + "x" * 94 for i in range(500))

    check(p, "typing + backspace", "hello world",
          lambda: (p.literal("hellp"), p.keys("BSpace"), p.literal("o world"), p.keys("Enter")))
    check(p, "UTF-8 typed (é 🙂 ü)", "héllo 🙂 ünïcode", lambda: (p.literal("héllo 🙂 ünïcode"), p.keys("Enter")))
    check(p, "typed prefix + bracketed paste 3000", "summarise: " + long1,
          lambda: (p.literal("summarise: "), p.paste(long1), p.keys("Enter")))
    check(p, "bracketed multi-line paste (50 lines)", multi, lambda: (p.paste(multi), p.keys("Enter")))
    check(p, "bracketed paste 50 KB, 500 lines", huge, lambda: (p.paste(huge), p.keys("Enter")))
    check(p, "unbracketed paste-buffer 3000 (1 line)", long1, lambda: (p.paste(long1, bracketed=False), p.keys("Enter")))
    check(p, "send-keys -l 5000 chars", long1 + long1[:2000], lambda: (p.literal(long1 + long1[:2000]), p.keys("Enter")))
    check(p, "paste then backspace removes the paste", "keep",
          lambda: (p.literal("keep"), p.paste(long1), p.keys("BSpace"), p.keys("Enter")))
    check(p, "Ctrl-U and idle Ctrl-C clear the line", "clean",
          lambda: (p.literal("junk"), p.keys("C-u"), p.literal("more junk"), p.keys("C-c"), p.literal("clean"), p.keys("Enter")))

    # Ctrl-C while a turn is streaming: the CLI gets an interrupt and ends the turn.
    start = len(p.read())
    try:
        p.literal("SLOW count"); p.keys("Enter")
        p.wait(lambda e: e["event"] == "text_delta", "streaming", start=start)
        p.keys("C-c")
        p.wait(lambda e: e["event"] == "interrupt_sent", "interrupt_sent", start=start)
        done = p.wait(lambda e: e["event"] == "turn_finished", "turn_finished", start=start)
        ok, detail = done["subtype"] == "error_during_execution", f"turn ended as {done['subtype']}"
    except Exception as e:
        ok, detail = False, f"{type(e).__name__}: {e}"
    results.append(("Ctrl-C interrupts a running turn", ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {'Ctrl-C interrupts a running turn':<44} {detail}", flush=True)
    check(p, "next message after interrupt", "after interrupt", lambda: (p.literal("after interrupt"), p.keys("Enter")))

    check(p, "app inbox (FIFO) 3000 chars", long1, lambda: p.to_inbox({"type": "user", "text": long1}))

    screen = p.capture()
    shown = f"[pasted {len(long1)} chars]" in screen and f"[pasted {len(multi)} chars, 50 lines]" in screen
    results.append(("pane shows paste placeholders", shown, ""))
    print(f"{'PASS' if shown else 'FAIL'}  pane shows paste placeholders", flush=True)
    with open(os.path.join(OUT, "fake-pane.txt"), "w") as f:
        f.write(screen)


def real_case():
    p = Pane("claude", CLAUDE)
    filler = "\n".join(f"Note {i:02d}: the quick brown fox jumps over the lazy dog, again and again." for i in range(1, 61))
    text = filler + "\nThe code word is ZEPHYR-4821.\nReply with only the code word from the very last line above."
    check(p, f"Claude Code: bracketed paste {len(text)} chars", text, lambda: (p.paste(text), p.keys("Enter")),
          turn_timeout=90, expect_result="ZEPHYR-4821")
    with open(os.path.join(OUT, "claude-pane.txt"), "w") as f:
        f.write(p.capture())


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    subprocess.run(["tmux", "-L", SOCK, "kill-server"], capture_output=True, env=ENV)
    try:
        fake_cases()
        if "--real" in sys.argv:
            real_case()
    finally:
        subprocess.run(["tmux", "-L", SOCK, "kill-server"], capture_output=True, env=ENV)
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)
