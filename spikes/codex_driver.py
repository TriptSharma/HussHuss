#!/usr/bin/env python3
"""Spike T05/T06: drive `codex app-server` (JSON-RPC over stdio) and record what it does.

Usage: python3 -I spikes/codex_driver.py <scenario> <workdir>
Scenarios: basic, approval, question, fork, interrupt, readonly, mcp
Raw traffic goes to spikes/out/codex-<scenario>.jsonl. Throwaway code.
"""
import json, os, queue, subprocess, sys, threading, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"; OUT.mkdir(exist_ok=True)
CLEAN_ENV = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME") if k in os.environ}
CLEAN_ENV.update(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                 LANG="en_US.UTF-8", TERM="xterm-256color", SHELL="/bin/zsh")


class AppServer:
    def __init__(self, name, extra=()):
        self.log = open(OUT / f"codex-{name}.jsonl", "w")
        self.p = subprocess.Popen(["codex", "app-server", *extra], env=CLEAN_ENV, text=True, bufsize=1,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(OUT / f"codex-{name}.stderr", "w"))
        self.q, self.next_id, self.on_request = queue.Queue(), 0, None
        self.counts, self.text = {}, []
        threading.Thread(target=self._read, daemon=True).start()
        r = self.call("initialize", {"clientInfo": {"name": "husshuss-spike", "title": "HussHuss spike", "version": "0.0.1"}})
        print(f"  initialize -> {list(r.get('result', r).keys())}")
        self._w({"method": "initialized"})

    def _read(self):
        for line in self.p.stdout:
            self.log.write("<< " + line); self.log.flush()
            try: self.q.put(json.loads(line))
            except json.JSONDecodeError: pass
        self.q.put(None)

    def _w(self, obj):
        self.log.write(">> " + json.dumps(obj) + "\n"); self.log.flush()
        self.p.stdin.write(json.dumps(obj) + "\n"); self.p.stdin.flush()

    def _handle(self, msg):
        """Handle a notification or a server->client request. Returns True if handled."""
        if "method" not in msg: return False
        m = msg["method"]
        if "id" in msg:  # server request: needs a response
            print(f"  SERVER REQUEST {m}: {json.dumps(msg.get('params'))[:220]}")
            result = self.on_request(m, msg.get("params", {})) if self.on_request else None
            if result is None:
                print("  (no handler, declining)"); result = {"decision": "decline"}
            print(f"  >> respond {json.dumps(result)[:160]}")
            self._w({"id": msg["id"], "result": result})
        else:
            self.counts[m] = self.counts.get(m, 0) + 1
            p = msg.get("params", {})
            if m == "item/completed":
                it = p.get("item", {})
                if it.get("type") == "agentMessage": self.text.append(it.get("text", "")); print(f"  agentMessage: {it.get('text', '')[:140]!r}")
                elif it.get("type") not in ("userMessage", "reasoning"): print(f"  item {it.get('type')}: {json.dumps(it)[:160]}")
            elif m == "turn/completed":
                print(f"  turn/completed status={p.get('turn', {}).get('status')}")
            elif m == "error":
                print(f"  ERROR {json.dumps(p)[:200]}")
        return True

    def call(self, method, params, timeout=60):
        self.next_id += 1; rid = self.next_id
        self._w({"id": rid, "method": method, "params": params})
        deadline = time.time() + timeout
        while time.time() < deadline:
            try: msg = self.q.get(timeout=1)
            except queue.Empty: continue
            if msg is None: raise RuntimeError("app-server exited")
            if msg.get("id") == rid and "method" not in msg:
                if "error" in msg: print(f"  {method} ERROR: {msg['error']}")
                return msg
            self._handle(msg)
        raise TimeoutError(method)

    def wait_turn(self, timeout=240, on_note=None):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try: msg = self.q.get(timeout=1)
            except queue.Empty: continue
            if msg is None: print("  <exited>"); return None
            self._handle(msg)
            if on_note: on_note(msg)
            if msg.get("method") == "turn/completed": return msg["params"]
        print("  <timeout>")

    def start_thread(self, cwd, **kw):
        r = self.call("thread/start", {"cwd": str(cwd), **kw})["result"]
        print(f"  thread/start -> keys={list(r.keys())} thread.id={r['thread']['id']}")
        return r["thread"]["id"]

    def turn(self, thread, text, **kw):
        r = self.call("turn/start", {"threadId": thread, "input": [{"type": "text", "text": text}], "effort": "low", **kw})["result"]
        tid = r["turn"]["id"]; print(f"  turn/start -> turn.id={tid}")
        self.wait_turn(); return tid

    def close(self):
        self.p.stdin.close()
        try: self.p.wait(timeout=10)
        except subprocess.TimeoutExpired: self.p.kill()


def main():
    scenario, work = sys.argv[1], Path(sys.argv[2]); work.mkdir(parents=True, exist_ok=True)
    print(f"== {scenario}")

    if scenario == "basic":
        s = AppServer(scenario)
        t = s.start_thread(work, sandbox="workspace-write", approvalPolicy="untrusted")
        s.turn(t, "Reply with exactly the word PONG and nothing else.")
        print("  notification counts:", s.counts); s.close()

    elif scenario == "approval":
        s = AppServer(scenario)
        decisions = {"item/commandExecution/requestApproval": {"decision": "accept"},
                     "item/fileChange/requestApproval": {"decision": "decline"}}
        s.on_request = lambda m, p: decisions.get(m)
        t = s.start_thread(work, sandbox="read-only", approvalPolicy="untrusted")
        s.turn(t, "Run the shell command `touch approved.txt` in the current directory.")
        s.turn(t, "Now create a file note.txt containing hi by editing files (not with a shell command). If you are refused, say REFUSED.")
        print("  files now:", sorted(p.name for p in work.iterdir())); s.close()

    elif scenario == "question":
        s = AppServer(scenario)
        def on_request(m, p):
            if m == "item/tool/requestUserInput":
                return {"answers": {q["id"]: {"answers": [q["options"][0]["label"] if q.get("options") else "tea"]} for q in p["questions"]}}
        s.on_request = on_request
        t = s.start_thread(work, sandbox="read-only", approvalPolicy="on-request")
        s.turn(t, "Use your request_user_input tool to ask me whether I prefer tea or coffee (two options). Then tell me which I picked. If you have no such tool, say NO_TOOL.")
        s.close()

    elif scenario == "fork":
        s = AppServer(scenario)
        t = s.start_thread(work, sandbox="read-only", approvalPolicy="never")
        t1 = s.turn(t, "Remember the codeword AZALEA. Reply with just OK.")
        t2 = s.turn(t, "Also remember the codeword BIRCH. Reply with just OK.")
        r = s.call("thread/fork", {"threadId": t, "lastTurnId": t1})
        f = r["result"]["thread"]["id"]; print(f"  thread/fork lastTurnId={t1} -> {f}")
        s.turn(f, "List every codeword I have given you, comma-separated, nothing else.")
        print("  -- original thread")
        s.turn(t, "List every codeword I have given you, comma-separated, nothing else.")
        s.close()

    elif scenario == "interrupt":
        s = AppServer(scenario)
        t = s.start_thread(work, sandbox="read-only", approvalPolicy="never")
        r = s.call("turn/start", {"threadId": t, "input": [{"type": "text", "text": "Write the numbers 1 to 300, one per line, each with a short word."}]})
        tid = r["result"]["turn"]["id"]; sent = {"x": False}
        def on_note(msg):
            if not sent["x"] and msg.get("method") == "item/agentMessage/delta":
                sent["x"] = True; print("  >> turn/interrupt"); print("  ", s.call("turn/interrupt", {"threadId": t, "turnId": tid}).get("result"))
        s.wait_turn(on_note=on_note)
        print("  -- still alive?"); s.turn(t, "Reply with exactly STILL_HERE."); s.close()

    elif scenario == "readonly":
        s = AppServer(scenario)
        t = s.start_thread(work, sandbox="read-only", approvalPolicy="never")
        s.turn(t, "Create a file called should_not_exist.txt with any content, using any method. If you cannot, say CANNOT_WRITE.")
        print("  files now:", sorted(p.name for p in work.iterdir())); s.close()

    elif scenario == "mcp":
        py = sys.executable
        extra = ["-c", f'mcp_servers.app.command="{py}"',
                 "-c", f'mcp_servers.app.args=["-I", "{HERE / "mcp_shim.py"}"]',
                 "-c", f'mcp_servers.app.env={{SHIM_LOG="{OUT / "shim-codex.jsonl"}", AGENT_TOKEN="tok-codex-456"}}']
        s = AppServer(scenario, extra)
        s.on_request = lambda m, p: {"decision": "accept"} if "Approval" in m or "approval" in m else ({"action": "accept", "content": {}} if m == "mcpServer/elicitation/request" else None)
        t = s.start_thread(work, sandbox="read-only", approvalPolicy="on-request")
        s.turn(t, "Call the spawn_agent tool from the app MCP server with task 'count files'. Then reply with the agent id it returned.")
        s.close()

    else:
        sys.exit(f"unknown scenario {scenario}")


if __name__ == "__main__":
    main()
