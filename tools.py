"""Local tools J.A.R.V.I.S. can use on your computer.

Each tool is a JSON schema the model sees plus an async handler. Handlers that
can change things on your machine (shell commands) ask you to approve first.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import os
import platform
import shutil
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from typing import Any, Awaitable, Callable

import psutil

DATA_DIR = Path(os.environ.get("JARVIS_HOME", Path.home() / ".jarvis"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
MEMORY_FILE = DATA_DIR / "memory.json"

MAX_FILE_CHARS = 60_000
MAX_SHELL_OUTPUT = 20_000


# --------------------------------------------------------------------------- #
# Long-term memory
# --------------------------------------------------------------------------- #
def load_memories() -> list[dict]:
    try:
        return json.loads(MEMORY_FILE.read_text("utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return []


def save_memories(items: list[dict]) -> None:
    MEMORY_FILE.write_text(json.dumps(items, indent=2), "utf-8")


# --------------------------------------------------------------------------- #
# Telemetry (also used by the HUD's live panel)
# --------------------------------------------------------------------------- #
def system_snapshot() -> dict:
    vm = psutil.virtual_memory()
    disk = psutil.disk_usage(str(Path.home().anchor or "/"))
    net = psutil.net_io_counters()
    batt = None
    try:
        b = psutil.sensors_battery()
        if b:
            batt = {"percent": round(b.percent), "plugged_in": b.power_plugged}
    except Exception:
        pass
    return {
        "os": f"{platform.system()} {platform.release()}",
        "host": platform.node(),
        "cpu_percent": psutil.cpu_percent(interval=None),
        "cpu_cores": psutil.cpu_count(),
        "memory_percent": vm.percent,
        "memory_used_gb": round(vm.used / 1e9, 1),
        "memory_total_gb": round(vm.total / 1e9, 1),
        "disk_percent": disk.percent,
        "disk_free_gb": round(disk.free / 1e9, 1),
        "net_sent_mb": round(net.bytes_sent / 1e6, 1),
        "net_recv_mb": round(net.bytes_recv / 1e6, 1),
        "battery": batt,
        "uptime_hours": round((time.time() - psutil.boot_time()) / 3600, 1),
        "process_count": len(psutil.pids()),
    }


def top_processes(n: int = 8) -> list[dict]:
    procs = []
    for p in psutil.process_iter(["pid", "name", "cpu_percent", "memory_percent"]):
        info = p.info
        procs.append({
            "pid": info["pid"],
            "name": info["name"],
            "cpu": round(info["cpu_percent"] or 0, 1),
            "mem": round(info["memory_percent"] or 0, 1),
        })
    procs.sort(key=lambda x: (x["cpu"], x["mem"]), reverse=True)
    return procs[:n]


# --------------------------------------------------------------------------- #
# Tool context: lets handlers talk to the UI (approvals, timers)
# --------------------------------------------------------------------------- #
class ToolContext:
    def __init__(self, send: Callable[[dict], Awaitable[None]],
                 confirm: Callable[[str, str, str], Awaitable[bool]]):
        self.send = send
        self.confirm = confirm


# --------------------------------------------------------------------------- #
# Handlers
# --------------------------------------------------------------------------- #
async def t_system_status(args: dict, ctx: ToolContext) -> str:
    snap = system_snapshot()
    if args.get("include_processes"):
        snap["top_processes"] = top_processes()
    return json.dumps(snap)


async def t_get_datetime(args: dict, ctx: ToolContext) -> str:
    now = dt.datetime.now().astimezone()
    return now.strftime("%A %d %B %Y, %H:%M:%S %Z (UTC%z)")


async def t_open_url(args: dict, ctx: ToolContext) -> str:
    url = args["url"].strip()
    if not url.startswith(("http://", "https://")):
        url = "https://" + url
    await asyncio.to_thread(webbrowser.open, url)
    return f"Opened {url} in the default browser."


async def t_open_application(args: dict, ctx: ToolContext) -> str:
    name = args["name"].strip()
    system = platform.system()
    try:
        if system == "Darwin":
            cmd = ["open", "-a", name]
        elif system == "Windows":
            # `start` resolves App Paths registrations (chrome, spotify, etc.)
            cmd = ["cmd", "/c", "start", "", name]
        else:
            exe = shutil.which(name) or shutil.which(name.lower())
            cmd = [exe] if exe else ["gtk-launch", name.lower()]
        proc = await asyncio.to_thread(
            subprocess.Popen, cmd, stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE, start_new_session=True)
        await asyncio.sleep(0.8)
        if proc.poll() not in (None, 0):
            err = (proc.stderr.read() or b"").decode(errors="replace").strip()
            return f"ERROR: could not launch '{name}'. {err}"
        return f"Launched {name}."
    except FileNotFoundError:
        return f"ERROR: no application called '{name}' was found."


async def t_run_shell_command(args: dict, ctx: ToolContext) -> str:
    command = args["command"]
    reason = args.get("reason", "")
    approved = await ctx.confirm("run_shell_command", command, reason)
    if not approved:
        return "The user declined to run this command."
    shell = ["powershell", "-NoProfile", "-Command", command] if platform.system() == "Windows" else None
    try:
        if shell:
            proc = await asyncio.create_subprocess_exec(
                *shell, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                cwd=str(Path.home()))
        else:
            proc = await asyncio.create_subprocess_shell(
                command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                cwd=str(Path.home()))
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=120)
        except asyncio.TimeoutError:
            proc.kill()
            return "ERROR: command timed out after 120 seconds."
        text = out.decode(errors="replace")
        if len(text) > MAX_SHELL_OUTPUT:
            text = text[:MAX_SHELL_OUTPUT] + "\n…[output truncated]"
        return f"exit code {proc.returncode}\n{text}"
    except Exception as e:  # noqa: BLE001
        return f"ERROR: {e}"


def _resolve(p: str) -> Path:
    return Path(os.path.expandvars(os.path.expanduser(p))).resolve()


async def t_list_directory(args: dict, ctx: ToolContext) -> str:
    path = _resolve(args.get("path") or "~")
    if not path.is_dir():
        return f"ERROR: {path} is not a directory."
    entries = []
    for child in sorted(path.iterdir(), key=lambda c: (not c.is_dir(), c.name.lower()))[:300]:
        try:
            size = child.stat().st_size if child.is_file() else None
        except OSError:
            size = None
        entries.append(("📁 " if child.is_dir() else "   ") + child.name +
                       (f"  ({size:,} bytes)" if size is not None else ""))
    return f"{path}\n" + "\n".join(entries)


async def t_read_file(args: dict, ctx: ToolContext) -> str:
    path = _resolve(args["path"])
    if not path.is_file():
        return f"ERROR: {path} is not a file."
    text = await asyncio.to_thread(path.read_text, "utf-8", "replace")
    if len(text) > MAX_FILE_CHARS:
        text = text[:MAX_FILE_CHARS] + "\n…[truncated — file continues]"
    return text


async def t_write_file(args: dict, ctx: ToolContext) -> str:
    path = _resolve(args["path"])
    exists = path.exists()
    preview = args["content"][:600]
    label = f"{'OVERWRITE' if exists else 'CREATE'} {path}\n\n{preview}"
    if not await ctx.confirm("write_file", label, args.get("reason", "")):
        return "The user declined the file write."
    path.parent.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(path.write_text, args["content"], "utf-8")
    return f"Wrote {len(args['content']):,} characters to {path}."


async def t_remember(args: dict, ctx: ToolContext) -> str:
    items = load_memories()
    items.append({"fact": args["fact"].strip(), "saved": dt.date.today().isoformat()})
    save_memories(items)
    await ctx.send({"type": "memory", "count": len(items)})
    return f"Stored. I now hold {len(items)} memories."


async def t_forget(args: dict, ctx: ToolContext) -> str:
    query = args["query"].lower()
    items = load_memories()
    keep = [m for m in items if query not in m["fact"].lower()]
    removed = len(items) - len(keep)
    save_memories(keep)
    await ctx.send({"type": "memory", "count": len(keep)})
    return f"Removed {removed} memory item(s)."


async def t_set_timer(args: dict, ctx: ToolContext) -> str:
    seconds = int(args["seconds"])
    label = args.get("label") or "Timer"
    await ctx.send({"type": "timer", "seconds": seconds, "label": label})
    return f"Timer '{label}' set for {seconds} seconds. The HUD will alert the user."


# --------------------------------------------------------------------------- #
# Schemas
# --------------------------------------------------------------------------- #
def _tool(name, description, props, required, handler):
    return {
        "schema": {
            "name": name,
            "description": description,
            "eager_input_streaming": True,
            "input_schema": {
                "type": "object",
                "properties": props,
                "required": required,
                "additionalProperties": False,
            },
        },
        "handler": handler,
    }


TOOLS = {t["schema"]["name"]: t for t in [
    _tool("system_status",
          "Live telemetry for the user's computer: CPU, memory, disk, network, battery, uptime. "
          "Set include_processes to list the heaviest running processes.",
          {"include_processes": {"type": "boolean"}}, [], t_system_status),
    _tool("get_datetime", "The exact current local date, time and timezone.", {}, [], t_get_datetime),
    _tool("open_url", "Open a web page in the user's default browser.",
          {"url": {"type": "string"}}, ["url"], t_open_url),
    _tool("open_application",
          "Launch a desktop application by name (e.g. 'Spotify', 'Visual Studio Code', 'Calculator').",
          {"name": {"type": "string"}}, ["name"], t_open_application),
    _tool("run_shell_command",
          "Run a shell command on the user's computer (bash/zsh on macOS & Linux, PowerShell on Windows), "
          "in their home directory. The user sees the command and must approve it before it runs. "
          "Prefer read-only commands; explain the purpose in `reason`.",
          {"command": {"type": "string"}, "reason": {"type": "string"}},
          ["command", "reason"], t_run_shell_command),
    _tool("list_directory", "List files in a folder on the user's computer. Defaults to the home folder.",
          {"path": {"type": "string"}}, [], t_list_directory),
    _tool("read_file", "Read a text file from the user's computer.",
          {"path": {"type": "string"}}, ["path"], t_read_file),
    _tool("write_file", "Create or overwrite a text file. The user must approve the write.",
          {"path": {"type": "string"}, "content": {"type": "string"}, "reason": {"type": "string"}},
          ["path", "content", "reason"], t_write_file),
    _tool("remember",
          "Save a durable fact about the user (preferences, names, projects, routines) to long-term memory "
          "so it is available in future sessions. Use when the user tells you something worth keeping or asks you to remember.",
          {"fact": {"type": "string"}}, ["fact"], t_remember),
    _tool("forget", "Delete long-term memories containing the given text.",
          {"query": {"type": "string"}}, ["query"], t_forget),
    _tool("set_timer", "Start a countdown timer on the HUD that alerts the user audibly when done.",
          {"seconds": {"type": "integer", "minimum": 1}, "label": {"type": "string"}},
          ["seconds"], t_set_timer),
]}

_TYPES = {"string": str, "integer": int, "boolean": bool, "number": (int, float)}


def validate_input(name: str, args: Any) -> str | None:
    """Return an error string if the (eagerly-streamed) input doesn't match the schema."""
    if name not in TOOLS:
        return f"unknown tool {name}"
    if not isinstance(args, dict):
        return "input is not an object"
    schema = TOOLS[name]["schema"]["input_schema"]
    for key in schema["required"]:
        if key not in args:
            return f"missing required field '{key}'"
    for key, val in args.items():
        spec = schema["properties"].get(key)
        if spec is None:
            return f"unexpected field '{key}'"
        py = _TYPES[spec["type"]]
        if not isinstance(val, py) or (spec["type"] == "integer" and isinstance(val, bool)):
            return f"field '{key}' must be {spec['type']}"
    return None


def client_tool_schemas() -> list[dict]:
    return [t["schema"] for t in TOOLS.values()]


SERVER_TOOLS = [
    {"type": "web_search_20260209", "name": "web_search", "max_uses": 5},
    {"type": "web_fetch_20260209", "name": "web_fetch", "max_uses": 5},
]


def platform_summary() -> str:
    return f"{platform.system()} {platform.release()} ({platform.machine()}), Python {sys.version.split()[0]}"
