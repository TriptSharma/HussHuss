#!/usr/bin/env python3
"""Spike T06: can Claude Code continue from a specific earlier message?

Builds a 3-turn session (codewords AZALEA, BIRCH, CEDAR), then tries:
  A. --resume <id> --fork-session            (whole-session fork, for comparison)
  B. --resume <id> --resume-session-at <uuid> (hidden SDK flag, if it exists)
  C. copy the transcript cut after turn 1 under a new session id, then --resume it
A correct fork at turn 1 knows only AZALEA. Throwaway code.
"""
import glob, json, os, subprocess, sys, uuid
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from claude_driver import Agent, CLEAN_ENV  # noqa: E402

work = Path(sys.argv[1]); work.mkdir(parents=True, exist_ok=True)
sid = str(uuid.uuid4())
ASK = "List every codeword I have given you, comma-separated, nothing else."

print(f"== build session {sid}")
a = Agent(["--session-id", sid], work, "fork-build")
for word in ("AZALEA", "BIRCH", "CEDAR"):
    a.send(f"Remember the codeword {word}. Reply with just OK."); a.turn()
a.close()

files = glob.glob(os.path.expanduser(f"~/.claude/projects/*/{sid}.jsonl"))
assert files, "transcript not found"
src = Path(files[0]); lines = src.read_text().splitlines()
entries = [json.loads(l) for l in lines]
print(f"  transcript: {src.parent.name}/{src.name}, {len(lines)} lines, types: {[e.get('type') for e in entries]}")


def user_text(e):
    c = e.get("message", {}).get("content")
    return c if isinstance(c, str) else " ".join(b.get("text", "") for b in c or [] if isinstance(b, dict))


cut = next(i for i, e in enumerate(entries) if e.get("type") == "user" and "BIRCH" in user_text(e))
last_turn1 = [e for e in entries[:cut] if e.get("type") == "assistant"][-1]
print(f"  turn-1 ends at line {cut}, last assistant uuid {last_turn1.get('uuid')}")


def ask(label, args):
    r = subprocess.run(["claude", "-p", "--model", "haiku", "--setting-sources", "project", "--strict-mcp-config",
                        "--output-format", "json", *args, ASK], cwd=work, env=CLEAN_ENV, capture_output=True, text=True, timeout=180)
    try:
        out = json.loads(r.stdout); print(f"  {label}: answer={out.get('result')!r} session={out.get('session_id')}")
    except json.JSONDecodeError:
        print(f"  {label}: exit {r.returncode} stdout={r.stdout[:200]!r} stderr={r.stderr[:300]!r}")


print("== A. --resume --fork-session")
ask("A", ["--resume", sid, "--fork-session"])

print("== B. --resume-session-at")
ask("B", ["--resume", sid, "--resume-session-at", last_turn1["uuid"], "--fork-session"])

print("== C. cut-down transcript copy")
new = str(uuid.uuid4())
with open(src.parent / f"{new}.jsonl", "w") as f:
    for e in entries[:cut]:
        if "sessionId" in e: e["sessionId"] = new
        f.write(json.dumps(e) + "\n")
ask("C", ["--resume", new])

print("== original, unchanged?")
ask("orig", ["--resume", sid, "--fork-session"])
