#!/usr/bin/env python3
"""Spike: a stand-in for `claude -p --input-format stream-json --output-format stream-json`.

Replies to every user message with what it received: length, line count and a short SHA-1,
so tests can check the runner delivered the exact text. A message starting with SLOW streams
for ~6 seconds so Ctrl-C interrupt can be tested. No model calls. Throwaway code.
"""
import hashlib, json, sys, threading, time

lock = threading.Lock()
interrupted = threading.Event()


def out(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()


def delta(text):
    out({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}}})


def reply(text):
    out({"type": "system", "subtype": "init", "session_id": "fake-session"})
    if text.startswith("SLOW"):
        for n in range(1, 31):
            if interrupted.is_set():
                interrupted.clear()
                out({"type": "result", "subtype": "error_during_execution", "result": None}); return
            delta(f"{n} "); time.sleep(0.2)
    h = hashlib.sha1(text.encode()).hexdigest()[:12]
    summary = f"received {len(text)} chars, {text.count(chr(10)) + 1} lines, sha1 {h}"
    delta(summary)
    out({"type": "result", "subtype": "success", "result": summary})


for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("type") == "user":
        content = msg["message"]["content"]
        text = content if isinstance(content, str) else "".join(b.get("text", "") for b in content)
        threading.Thread(target=reply, args=(text,), daemon=True).start()
    elif msg.get("type") == "control_request" and msg["request"].get("subtype") == "interrupt":
        interrupted.set()
        out({"type": "control_response", "response": {"subtype": "success", "request_id": msg["request_id"], "response": {}}})
