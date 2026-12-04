#!/usr/bin/env python3
"""Spike: minimal stdio MCP server standing in for the app's control tools.

Logs every tool call to $SHIM_LOG (JSON lines) and returns a canned answer.
No SDK, stdlib only. Not production code.
"""
import json, os, sys, time

LOG = os.environ.get("SHIM_LOG", "/dev/null")
TOOLS = [
    {"name": "spawn_agent", "description": "Start a sub-agent for a task. Returns its agent id.",
     "inputSchema": {"type": "object", "properties": {"task": {"type": "string"}, "name": {"type": "string"}},
                     "required": ["task"]}},
    {"name": "ask_user", "description": "Ask the user a question and wait for the answer.",
     "inputSchema": {"type": "object", "properties": {"question": {"type": "string"},
                     "options": {"type": "array", "items": {"type": "string"}}}, "required": ["question"]}},
]


def log(entry):
    with open(LOG, "a") as f:
        f.write(json.dumps({"t": time.time(), **entry}) + "\n")


def reply(msg_id, result=None, error=None):
    out = {"jsonrpc": "2.0", "id": msg_id}
    out["error" if error else "result"] = error or result
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()


for line in sys.stdin:
    if not line.strip():
        continue
    msg = json.loads(line)
    method, msg_id = msg.get("method"), msg.get("id")
    log({"method": method, "params": msg.get("params"), "env_agent": os.environ.get("AGENT_TOKEN")})
    if msg_id is None:
        continue  # notification
    if method == "initialize":
        reply(msg_id, {"protocolVersion": msg["params"].get("protocolVersion", "2025-06-18"),
                       "capabilities": {"tools": {}}, "serverInfo": {"name": "app", "version": "0.0.1"}})
    elif method == "tools/list":
        reply(msg_id, {"tools": TOOLS})
    elif method == "tools/call":
        name, args = msg["params"]["name"], msg["params"].get("arguments", {})
        text = {"spawn_agent": f"agent-{abs(hash(args.get('task', ''))) % 10000:04d} started",
                "ask_user": "The user picked: " + (args.get("options") or ["yes"])[0]}.get(name, "ok")
        reply(msg_id, {"content": [{"type": "text", "text": text}]})
    elif method == "ping":
        reply(msg_id, {})
    else:
        reply(msg_id, error={"code": -32601, "message": f"unknown method {method}"})
