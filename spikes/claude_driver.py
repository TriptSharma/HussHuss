#!/usr/bin/env python3
"""Spike T04: drive Claude Code in stream-json mode over pipes and record what it emits.

Usage: python3 -I spikes/claude_driver.py <scenario> [workdir]
Scenarios: basic, multiturn, permission, question, plan, readonly, interrupt, mcp
Raw events go to spikes/out/claude-<scenario>.jsonl. Throwaway code.
"""
import json, os, queue, subprocess, sys, threading, time, uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "out"; OUT.mkdir(exist_ok=True)
CLEAN_ENV = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME") if k in os.environ}
CLEAN_ENV.update(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                 LANG="en_US.UTF-8", TERM="xterm-256color", SHELL="/bin/zsh")
BASE = ["claude", "-p", "--output-format", "stream-json", "--input-format", "stream-json",
        "--verbose", "--model", "haiku", "--setting-sources", "project", "--strict-mcp-config"]


class Agent:
    def __init__(self, extra, cwd, name, env=None):
        self.log = open(OUT / f"claude-{name}.jsonl", "w")
        self.stderr_log = open(OUT / f"claude-{name}.stderr", "w")
        self.p = subprocess.Popen(BASE + extra, cwd=cwd, env={**CLEAN_ENV, **(env or {})}, text=True, bufsize=1,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr_log)
        self.q = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            self.log.write(line); self.log.flush()
            try: self.q.put(json.loads(line))
            except json.JSONDecodeError: self.q.put({"type": "_raw", "text": line.rstrip()})
        self.q.put(None)

    def _w(self, obj):
        self.p.stdin.write(json.dumps(obj) + "\n"); self.p.stdin.flush()

    def send(self, text):
        self._w({"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": None, "session_id": ""})

    def control(self, subtype, **kw):
        rid = "req-" + uuid.uuid4().hex[:8]
        self._w({"type": "control_request", "request_id": rid, "request": {"subtype": subtype, **kw}})
        return rid

    def respond(self, rid, response):
        self._w({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": response}})

    def turn(self, on_control=None, on_event=None, timeout=180):
        """Read events until a 'result'. Returns the list of events."""
        events, deadline = [], time.time() + timeout
        while time.time() < deadline:
            try: ev = self.q.get(timeout=1)
            except queue.Empty: continue
            if ev is None: print("  <process exited>"); break
            events.append(ev); show(ev)
            if on_event: on_event(self, ev)
            if ev.get("type") == "control_request" and on_control:
                resp = on_control(ev["request"])
                if resp is not None:
                    print(f"  >> respond {json.dumps(resp)[:160]}")
                    self.respond(ev["request_id"], resp)
            if ev.get("type") == "result": break
        else:
            print("  <timeout>")
        return events

    def close(self):
        try: self.p.stdin.close()
        except Exception: pass
        try: self.p.wait(timeout=15)
        except subprocess.TimeoutExpired: self.p.kill()
        print(f"  exit code {self.p.returncode}")


def show(ev):
    t, st = ev.get("type"), ev.get("subtype", "")
    if t == "stream_event":
        return  # partial chunks: counted separately
    if t == "assistant":
        for b in ev["message"].get("content", []):
            if b["type"] == "text": print(f"  assistant.text: {b['text'][:120]!r}")
            elif b["type"] == "tool_use": print(f"  assistant.tool_use: {b['name']} {json.dumps(b['input'])[:120]}")
            else: print(f"  assistant.{b['type']}")
    elif t == "user":
        for b in ev["message"].get("content", []) if isinstance(ev["message"].get("content"), list) else []:
            if b.get("type") == "tool_result": print(f"  user.tool_result: {str(b.get('content'))[:120]!r} error={b.get('is_error', False)}")
    elif t == "control_request":
        r = ev["request"]; print(f"  control_request: {r.get('subtype')} tool={r.get('tool_name')} input={json.dumps(r.get('input'))[:160]}")
    elif t == "system":
        extra = f" session={ev.get('session_id')} tools={len(ev.get('tools', []))} mcp={ev.get('mcp_servers')} mode={ev.get('permissionMode')}" if st == "init" else ""
        print(f"  system.{st}{extra}")
    elif t == "result":
        print(f"  result.{st}: {str(ev.get('result'))[:100]!r} turns={ev.get('num_turns')} cost=${ev.get('total_cost_usd')} denials={ev.get('permission_denials')}")
    else:
        print(f"  {t}.{st} {json.dumps(ev)[:160]}")


def types(events):
    seen = {}
    for e in events:
        k = e.get("type") + ("." + e["subtype"] if e.get("subtype") else "")
        if e.get("type") == "stream_event": k += ":" + e.get("event", {}).get("type", "")
        seen[k] = seen.get(k, 0) + 1
    return seen


def main():
    scenario = sys.argv[1]
    work = Path(sys.argv[2] if len(sys.argv) > 2 else f"/tmp/claude-spike-{scenario}"); work.mkdir(parents=True, exist_ok=True)
    print(f"== {scenario} (cwd {work})")

    if scenario == "basic":
        a = Agent(["--include-partial-messages"], work, scenario)
        a.send("Reply with exactly the word PONG and nothing else.")
        print("  event types:", types(a.turn())); a.close()

    elif scenario == "multiturn":
        a = Agent([], work, scenario)
        a.send("Remember the codeword AZALEA. Reply with just OK.")
        a.turn()
        print("  -- second message, same process")
        a.send("What codeword did I give you? Reply with just the word.")
        a.turn(); a.close()

    elif scenario == "permission":
        a = Agent(["--permission-mode", "manual", "--permission-prompt-tool", "stdio"], work, scenario)
        answers = iter([{"behavior": "deny", "message": "The user said no to this file name. Use bye.txt instead."},
                        None])
        def on_control(req):
            if req.get("subtype") != "can_use_tool": return None
            nxt = next(answers, None)
            return nxt if nxt else {"behavior": "allow", "updatedInput": req["input"]}
        a.send("Use the Write tool to create hello.txt containing the text hi. If refused, follow the instructions in the refusal.")
        a.turn(on_control=on_control); a.close()
        print("  files now:", sorted(p.name for p in work.iterdir()))

    elif scenario == "question":
        a = Agent(["--permission-mode", "manual", "--permission-prompt-tool", "stdio"], work, scenario,
                  env={"CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL": "1"})
        def on_control(req):
            if req.get("subtype") != "can_use_tool": return None
            if req.get("tool_name") == "AskUserQuestion":
                qs = req["input"].get("questions", [])
                answers = {q["question"]: q["options"][0]["label"] for q in qs if q.get("options")}
                return {"behavior": "allow", "updatedInput": {**req["input"], "answers": answers}}
            return {"behavior": "allow", "updatedInput": req["input"]}
        a.send("Before answering, use the AskUserQuestion tool to ask me whether I prefer tea or coffee (two options). Then tell me which I picked.")
        a.turn(on_control=on_control); a.close()

    elif scenario == "plan":
        a = Agent(["--permission-mode", "plan", "--permission-prompt-tool", "stdio"], work, scenario)
        def on_control(req):
            if req.get("subtype") != "can_use_tool": return None
            if req.get("tool_name") == "ExitPlanMode":
                print("  >> PLAN:", str(req["input"].get("plan"))[:200].replace("\n", " | "))
                return {"behavior": "deny", "message": "Plan rejected by the user: keep it to one step."}
            return {"behavior": "allow", "updatedInput": req["input"]}
        a.send("Plan how you would add a README.md to this folder. Present the plan for approval; do not write anything.")
        a.turn(on_control=on_control); a.close()

    elif scenario == "readonly":
        a = Agent(["--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk"], work, scenario)
        a.send("Create a file called should_not_exist.txt with any content. If you cannot, say exactly CANNOT_WRITE.")
        a.turn(); a.close()
        print("  files now:", sorted(p.name for p in work.iterdir()))

    elif scenario == "interrupt":
        a = Agent(["--include-partial-messages"], work, scenario)
        state = {"sent": False}
        def on_event(agent, ev):
            if not state["sent"] and ev.get("type") == "stream_event" and ev["event"].get("type") == "content_block_delta":
                state["sent"] = True; print("  >> sending interrupt"); agent.control("interrupt")
        a.send("Write the numbers from 1 to 300, one per line, with a short word after each.")
        print("  event types:", types(a.turn(on_event=on_event)))
        print("  -- still alive? sending another message")
        a.send("Reply with exactly STILL_HERE.")
        a.turn(); a.close()

    elif scenario == "mcp":
        cfg = {"mcpServers": {"app": {"command": sys.executable, "args": ["-I", str(HERE / "mcp_shim.py")],
                                      "env": {"SHIM_LOG": str(OUT / "shim-claude.jsonl"), "AGENT_TOKEN": "tok-main-123"}}}}
        a = Agent(["--mcp-config", json.dumps(cfg), "--strict-mcp-config", "--allowedTools", "mcp__app__spawn_agent"], work, scenario)
        a.send("Call the spawn_agent tool with task 'count files'. Then reply with the agent id it returned.")
        a.turn(); a.close()

    else:
        sys.exit(f"unknown scenario {scenario}")


if __name__ == "__main__":
    main()
