"""Plan mode: run requests through Claude Code (`claude -p`), so usage counts
against your Claude Pro/Max subscription instead of an API key.

Usage guards (all configurable in Settings):
  • lightweight model by default (Haiku), low effort
  • a cap on tool steps per request
  • ARCHI refuses new requests once your plan's 5-hour or 7-day usage
    reaches a set percentage, reported live by Claude Code
  • a daily request limit
  • conversations auto-refresh after N exchanges or 20 idle minutes, so old
    context isn't re-sent forever
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import os
import re
import shutil
import signal
import sys
import time
from pathlib import Path

import tools as T

HERE = Path(__file__).parent
USAGE_FILE = T.DATA_DIR / "usage.json"
WORKSPACE = T.DATA_DIR / "workspace"
WORKSPACE.mkdir(parents=True, exist_ok=True)
IDLE_RESET_SECONDS = 20 * 60

# Live plan usage reported by Claude Code: {"five_hour": {...}, "seven_day": {...}}
PLAN_USAGE: dict = {}
ACTIVE_PROCS: set[asyncio.subprocess.Process] = set()

TOOL_NAME = {"WebSearch": "web_search", "WebFetch": "web_fetch"}
CONNECTORS: list[str] = []   # claude.ai connectors Claude Code reported on the last request

# Smart routing: everyday chat on the light model, hard work on the smart one.
HARD_RX = re.compile(r"\b(think( really)? hard|in depth|step[- ]by[- ]step|explain|essay|outline|proofread|edit my|"
                     r"solve|prove|derive|integral|derivative|calculus|physics|chemistry|equation|optimi[sz]|"
                     r"plan (my|out|a)|study plan|compare|analy[sz]e|summari[sz]e|research|debug|code|program|"
                     r"write (a|an|me|my)|draft|create (a|an)|build|fix)\b", re.I)
OPUS_RX = re.compile(r"\b(think really hard|use opus|maximum effort|be extremely thorough)\b", re.I)


def choose_model(text: str, cfg: dict, has_files: bool) -> str:
    base = cfg.get("plan_model", "haiku")
    if not cfg.get("smart_routing", True):
        return base
    if OPUS_RX.search(text):
        return "opus"
    if has_files or HARD_RX.search(text) or len(text) > 280:
        return cfg.get("smart_model", "sonnet")
    return base


# --------------------------------------------------------------------------- #
# Claude Code discovery / auth
# --------------------------------------------------------------------------- #
def find_claude() -> str | None:
    found = shutil.which("claude")
    if found:
        return found
    home = Path.home()
    for p in (home / ".local/bin/claude", home / ".claude/local/claude", Path("/opt/homebrew/bin/claude"),
              Path("/usr/local/bin/claude"), home / "AppData/Roaming/npm/claude.cmd",
              home / ".local/bin/claude.exe"):
        if p.exists():
            return str(p)
    return None


def _clean_env() -> dict:
    env = dict(os.environ)
    # Make sure Claude Code uses your subscription login, never an API key.
    for k in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"):
        env.pop(k, None)
    env["MCP_TOOL_TIMEOUT"] = "330000"  # leave time for you to approve commands
    return env


def _env_for(cfg: dict) -> dict:
    env = _clean_env()
    if not cfg.get("claude_connectors", True):
        env["ENABLE_CLAUDEAI_MCP_SERVERS"] = "false"
    return env


async def auth_status() -> dict:
    exe = find_claude()
    if not exe:
        return {"installed": False, "loggedIn": False}
    try:
        p = await asyncio.create_subprocess_exec(
            exe, "auth", "status", "--json", stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env=_clean_env())
        out, _ = await asyncio.wait_for(p.communicate(), 20)
        data = json.loads(out or b"{}")
        return {"installed": True, "loggedIn": bool(data.get("loggedIn")),
                "authMethod": data.get("authMethod")}
    except Exception:  # noqa: BLE001
        return {"installed": True, "loggedIn": None}


# --------------------------------------------------------------------------- #
# Usage accounting
# --------------------------------------------------------------------------- #
def _usage_file() -> dict:
    try:
        d = json.loads(USAGE_FILE.read_text())
    except Exception:  # noqa: BLE001
        d = {}
    today = dt.date.today().isoformat()
    if d.get("date") != today:
        d = {"date": today, "requests": 0}
    return d


def requests_today() -> int:
    return _usage_file()["requests"]


def _bump_requests() -> int:
    d = _usage_file()
    d["requests"] += 1
    USAGE_FILE.write_text(json.dumps(d))
    return d["requests"]


def usage_snapshot(cfg: dict) -> dict:
    return {"type": "usage", "plan": PLAN_USAGE, "requests_today": requests_today(),
            "daily_limit": int(cfg.get("daily_request_limit", 100)),
            "cap_percent": int(cfg.get("usage_cap_percent", 60))}


def _fmt_reset(ts) -> str:
    try:
        return dt.datetime.fromtimestamp(int(ts)).strftime("%-I:%M %p on %a" if os.name != "nt" else "%I:%M %p on %a")
    except Exception:  # noqa: BLE001
        return "later"


def guard(cfg: dict) -> str | None:
    """Return a refusal message if a usage limit has been reached."""
    cap = int(cfg.get("usage_cap_percent", 60))
    names = {"five_hour": "five-hour", "seven_day": "weekly"}
    for key, label in names.items():
        w = PLAN_USAGE.get(key)
        if w and w.get("utilization") is not None and w["utilization"] * 100 >= cap:
            return (f"I've paused myself: your {label} Claude plan usage is at "
                    f"{round(w['utilization'] * 100)} percent, and your limit for me is {cap} percent. "
                    f"It resets at {_fmt_reset(w.get('resetsAt'))}. You can raise the limit in Settings.")
    limit = int(cfg.get("daily_request_limit", 100))
    if requests_today() >= limit:
        return (f"I've reached today's limit of {limit} requests, so I'm standing down until tomorrow "
                f"to protect your plan. You can raise it in Settings.")
    return None


# --------------------------------------------------------------------------- #
# The turn
# --------------------------------------------------------------------------- #
def _mcp_config(port: int, token: str, full: bool) -> str:
    return json.dumps({"mcpServers": {"archie": {
        "type": "stdio", "command": sys.executable, "args": [str(HERE / "mcp_tools.py")],
        "env": {"ARCHI_URL": f"http://127.0.0.1:{port}", "ARCHI_TOKEN": token, "ARCHI_FULL": "1" if full else "0",
                "ARCHI_HOME": str(T.DATA_DIR), "PYTHONPATH": str(HERE)},
    }}})


async def kill_all() -> None:
    for p in list(ACTIVE_PROCS):
        _kill(p)


def _kill(p) -> None:
    try:
        if os.name == "nt":
            p.kill()
        else:
            os.killpg(p.pid, signal.SIGTERM)
    except Exception:  # noqa: BLE001
        pass


async def run_plan_turn(session, text: str, cfg: dict, system_prompt: str, port: int, token: str,
                        files: list[str] | None = None) -> None:
    send = session.send
    exe = find_claude()
    if not exe:
        await send({"type": "error", "message":
                    "Claude Code isn't installed on this computer. Quit ARCHI and run the installer again; it will offer to install it."})
        return

    refusal = guard(cfg)
    if refusal:
        await send({"type": "text", "delta": refusal})
        return

    # Refresh the conversation periodically so old context isn't re-sent forever.
    max_ex = int(cfg.get("max_exchanges", 12))
    if session.plan_sid and (session.plan_exchanges >= max_ex
                             or time.time() - session.plan_last > IDLE_RESET_SECONDS):
        session.plan_sid, session.plan_exchanges = None, 0
        await send({"type": "context_refresh"})

    files = files or []
    full = bool(cfg.get("full_tools", True))
    web = cfg.get("web_enabled", True)
    tool_list = (["Read", "Write", "Edit", "Bash", "Glob", "Grep"] if full else (["Read"] if files else []))
    tool_list += ["WebSearch", "WebFetch"] if web else []
    allowed = ["mcp__archie", "Read", "Glob", "Grep"] + (["WebSearch", "WebFetch"] if web else [])
    model = choose_model(text, cfg, bool(files))
    await send({"type": "model", "name": model})
    base = [exe, "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
            "--model", model, "--effort", cfg.get("plan_effort", "low"),
            "--max-turns", str(int(cfg.get("max_steps", 10))),
            "--tools", ",".join(tool_list), "--allowedTools", " ".join(allowed),
            "--mcp-config", _mcp_config(port, token, full), "--strict-mcp-config",
            "--setting-sources", "", "--disable-slash-commands",
            "--add-dir", str(T.DATA_DIR / "uploads"),
            "--system-prompt", system_prompt]
    if full:
        # Every Write / Edit / Bash (and any connector action) is routed to Archi's approval screen.
        base += ["--permission-prompt-tool", "mcp__archie__approve", "--add-dir", str(Path.home())]
    else:
        base += ["--permission-prompts", "none"]
    if files:
        text = text + "\n\n[Ishan attached these files — open them with the Read tool: " + ", ".join(files) + "]"

    for attempt in range(2):
        cmd = base + (["--resume", session.plan_sid] if session.plan_sid else [])
        _bump_requests()
        result = await _stream(session, cmd, text, cfg)
        if result.get("retry_fresh") and session.plan_sid and attempt == 0:
            session.plan_sid = None
            continue
        break
    session.plan_last = time.time()
    await send(usage_snapshot(cfg))


async def _stream(session, cmd: list[str], text: str, cfg: dict) -> dict:
    send = session.send
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, cwd=str(WORKSPACE), env=_env_for(cfg),
        start_new_session=(os.name != "nt"), limit=16 * 1024 * 1024)
    ACTIVE_PROCS.add(proc)
    session.plan_proc = proc
    proc.stdin.write(text.encode())
    await proc.stdin.drain()
    proc.stdin.close()

    produced_text = False
    need_gap = False
    outcome: dict = {}
    try:
        async for raw in proc.stdout:
            try:
                ev = json.loads(raw)
            except json.JSONDecodeError:
                continue
            et = ev.get("type")
            if ev.get("parent_tool_use_id"):
                continue
            if et == "system" and ev.get("subtype") == "init":
                CONNECTORS[:] = [m.get("name", "") for m in ev.get("mcp_servers", [])
                                 if m.get("name") != "archie" and m.get("status") in (None, "connected")]
            if et == "stream_event":
                e = ev["event"]
                if e["type"] == "content_block_start":
                    b = e["content_block"]
                    if b["type"] == "text" and produced_text and need_gap:
                        await send({"type": "text", "delta": "\n\n"})
                        need_gap = False
                    elif b["type"] == "thinking":
                        await send({"type": "thinking"})
                    elif b["type"] in ("tool_use", "server_tool_use"):
                        need_gap = True
                        await send({"type": "tool_pending", "id": b["id"], "name": _ui_name(b["name"])})
                elif e["type"] == "content_block_delta" and e["delta"].get("type") == "text_delta":
                    produced_text = True
                    await send({"type": "text", "delta": e["delta"]["text"]})
            elif et == "assistant":
                for b in ev["message"].get("content", []):
                    if b.get("type") in ("tool_use", "server_tool_use"):
                        await send({"type": "tool_start", "id": b["id"], "name": _ui_name(b["name"]),
                                    "input": b.get("input") or {}})
            elif et == "user":
                content = ev.get("message", {}).get("content", [])
                if isinstance(content, list):
                    for b in content:
                        if isinstance(b, dict) and b.get("type") == "tool_result":
                            await send({"type": "tool_end", "id": b.get("tool_use_id"),
                                        "ok": not b.get("is_error"), "summary": _summ(b.get("content"))})
            elif et == "rate_limit_event":
                info = ev.get("rate_limit_info", {})
                PLAN_USAGE.update(info.get("unifiedWindows") or {})
                if info.get("status") not in (None, "allowed", "allowed_warning"):
                    outcome["limited"] = True
            elif et == "result":
                if ev.get("session_id"):
                    session.plan_sid = ev["session_id"]
                    session.plan_exchanges += 1
                sub = ev.get("subtype")
                if sub == "error_max_turns":
                    await send({"type": "text", "delta": ("\n\n" if produced_text else "") +
                                "I've reached the step limit for a single request. Ask me to continue if you'd like."})
                elif ev.get("is_error") or (sub and sub != "success"):
                    msg = ev.get("result") or sub or "unknown error"
                    if "login" in str(msg).lower() or "auth" in str(msg).lower():
                        msg = "Claude Code isn't signed in. In Terminal, run:  claude auth login"
                    elif outcome.get("limited"):
                        msg = "Your Claude plan's usage limit has been reached. I'll be available again when it resets."
                    elif not produced_text and session.plan_sid:
                        outcome["retry_fresh"] = True
                        continue
                    await send({"type": "error", "message": str(msg)[:400]})
        await proc.wait()
        if proc.returncode not in (0, None) and not produced_text and not outcome:
            err = (await proc.stderr.read()).decode(errors="replace").strip()
            low = err.lower()
            if "login" in low or "auth" in low or "api key" in low:
                err = "Claude Code isn't signed in. In Terminal, run:  claude auth login"
            await send({"type": "error", "message": (err or f"Claude Code exited with code {proc.returncode}")[:400]})
    except asyncio.CancelledError:
        _kill(proc)
        raise
    finally:
        ACTIVE_PROCS.discard(proc)
        session.plan_proc = None
    return outcome


def _ui_name(name: str) -> str:
    if name.startswith("mcp__archie__"):
        return name[len("mcp__archie__"):]
    return TOOL_NAME.get(name, name)


def _summ(content) -> str:
    if isinstance(content, list):
        content = " ".join(c.get("text", "") for c in content if isinstance(c, dict))
    return str(content or "done")[:240]
