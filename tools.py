"""Local tools A.R.C.H.I. can use on your computer.

Each tool is a JSON schema the model sees plus an async handler. Handlers that
can change things on your machine (shell commands) ask you to approve first.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from typing import Any, Awaitable, Callable

import psutil

def _data_dir() -> Path:
    env = os.environ.get("ARCHI_HOME") or os.environ.get("JARVIS_HOME")
    if env:
        return Path(env)
    new, old = Path.home() / ".archie", Path.home() / ".jarvis"
    if not new.exists() and old.exists():
        try:
            old.rename(new)  # carry settings, memories and the voice model over from JARVIS
        except OSError:
            return old
    return new


DATA_DIR = _data_dir()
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


# Friendly names → real macOS app names
APP_ALIASES = {
    "chrome": "Google Chrome", "google chrome": "Google Chrome", "google": "Google Chrome", "browser": "Google Chrome",
    "vscode": "Visual Studio Code", "vs code": "Visual Studio Code", "code": "Visual Studio Code",
    "word": "Microsoft Word", "excel": "Microsoft Excel", "powerpoint": "Microsoft PowerPoint",
    "teams": "Microsoft Teams", "outlook": "Microsoft Outlook", "onenote": "Microsoft OneNote",
    "zoom": "zoom.us", "settings": "System Settings", "system preferences": "System Settings",
    "imessage": "Messages", "texts": "Messages", "app store": "App Store", "activity monitor": "Activity Monitor",
    "files": "Finder", "docs": "Google Docs", "keynote": "Keynote", "pages": "Pages", "numbers": "Numbers",
}


def _mac_apps() -> dict[str, str]:
    roots = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
             str(Path.home() / "Applications"), "/System/Library/CoreServices/Applications",
             "/System/Library/CoreServices", "/Applications/Setapp"]
    apps: dict[str, str] = {}
    for root in roots:
        for p in Path(root).glob("*.app"):
            apps.setdefault(p.stem, str(p))
        for p in Path(root).glob("*/*.app"):  # e.g. /Applications/Microsoft Office/…
            apps.setdefault(p.stem, str(p))
    return apps


def resolve_app(name: str) -> tuple[str | None, list[str]]:
    """Match a spoken app name to an installed app. Returns (path, suggestions)."""
    import difflib
    apps = _mac_apps()
    q = name.lower().strip()
    q = re.sub(r"^(the|my)\s+", "", q)
    q = re.sub(r"\s+(app|application)$", "", q).strip()
    q = APP_ALIASES.get(q, q).lower()
    lower = {k.lower(): k for k in apps}
    if q in lower:
        return apps[lower[q]], []
    starts = [k for k in lower if k.startswith(q)]
    if len(starts) >= 1:
        return apps[lower[sorted(starts, key=len)[0]]], []
    contains = [k for k in lower if q in k]
    if len(contains) == 1:
        return apps[lower[contains[0]]], []
    close = difflib.get_close_matches(q, list(lower), n=3, cutoff=0.72)
    if close:
        return apps[lower[close[0]]], []
    sugg = [lower[k] for k in (contains or difflib.get_close_matches(q, list(lower), n=4, cutoff=0.6))]
    return None, sugg


async def t_open_url(args: dict, ctx: ToolContext) -> str:
    url = args["url"].strip()
    if not url.startswith(("http://", "https://")):
        url = "https://" + url
    browser = (args.get("browser") or "").strip()
    if not browser and _cfg().get("open_in_screen", True):
        import integrations as I
        if await asyncio.to_thread(I.can_embed, url):
            await ctx.send({"type": "screen_url", "url": url, "title": args.get("title") or url})
            return f"Opened {url} inside Archi's screen panel (left), with Archi beside it."
    if platform.system() == "Darwin" and _cfg().get("sidebar_on_browse", True) and \
            (not browser or "chrome" in browser.lower()) and Path("/Applications/Google Chrome.app").exists():
        import integrations as I
        try:
            await asyncio.to_thread(I.chrome_sidebar, url)
            await ctx.send({"type": "sidebar", "on": True})
            return f"Opened {url} in Chrome; Archi is docked as a sidebar on the right and still listening."
        except Exception as e:  # noqa: BLE001
            await asyncio.to_thread(subprocess.run, ["open", "-a", "Google Chrome", url], capture_output=True)
            return f"Opened {url} in Chrome, but couldn't dock beside it: {e}"
    if browser and platform.system() == "Darwin":
        path, _ = await asyncio.to_thread(resolve_app, browser)
        if path:
            await asyncio.to_thread(subprocess.run, ["open", "-a", path, url], capture_output=True)
            return f"Opened {url} in {Path(path).stem}."
    await asyncio.to_thread(webbrowser.open, url)
    return f"Opened {url} in the default browser."


async def t_show_on_screen(args: dict, ctx: ToolContext) -> str:
    await ctx.send({"type": "screen_doc", "title": args["title"], "content": args["content"]})
    return "Shown on Archi's screen panel. Don't repeat it aloud; just say a sentence about it."


async def t_sidebar_mode(args: dict, ctx: ToolContext) -> str:
    import integrations as I
    on = bool(args.get("on", True))
    await asyncio.to_thread(I.chrome_sidebar if on else I.chrome_expand)
    await ctx.send({"type": "sidebar", "on": on})
    return "Docked as a sidebar next to Chrome." if on else "Back to full size."


async def t_open_application(args: dict, ctx: ToolContext) -> str:
    name = args["name"].strip()
    system = platform.system()
    try:
        if system == "Darwin":
            path, sugg = await asyncio.to_thread(resolve_app, name)
            if not path:
                hint = f" Did you mean: {', '.join(sugg)}?" if sugg else ""
                return f"ERROR: I couldn't find an app called '{name}' on this Mac.{hint}"
            r = await asyncio.to_thread(subprocess.run, ["open", "-a", path], capture_output=True, text=True)
            if r.returncode != 0:
                return f"ERROR: macOS couldn't open {Path(path).stem}. {r.stderr.strip()}"
            return f"Opened {Path(path).stem}."
        if system == "Windows":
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
# A.R.C.H.I. 3 — world, screen, Google, messages
# --------------------------------------------------------------------------- #
RUNTIME: dict = {}   # set by server.py: {"config": callable, "watcher": MessageWatcher}


def _cfg() -> dict:
    return RUNTIME["config"]() if "config" in RUNTIME else {}


def _bridge():
    c = _cfg()
    return c.get("google_url", ""), c.get("google_token", "")


def _planner_links() -> list[str]:
    return [l.strip() for l in (_cfg().get("planner_links") or "").splitlines() if l.strip()]


async def t_look_at_screen(args: dict, ctx: ToolContext):
    import integrations as I
    shot = await asyncio.to_thread(I.screenshot)
    app = await asyncio.to_thread(I.frontmost_app)
    await ctx.send({"type": "screen_glance"})
    return {**shot, "text": f"Screenshot of Ishan's main screen just now (frontmost app: {app or 'unknown'}). "
                            "It is not stored anywhere."}


async def t_get_news(args: dict, ctx: ToolContext) -> str:
    import integrations as I
    items = await asyncio.to_thread(I.news, args.get("topic"), int(args.get("limit") or 8),
                                    _cfg().get("news_region", "US"))
    if not items:
        return "No headlines found."
    return "\n".join(f"- {it['title']} ({it['source']}, {it['published'][:16].replace('T', ' ')})" for it in items)


async def t_get_weather(args: dict, ctx: ToolContext) -> str:
    import integrations as I
    city = args.get("city") or _cfg().get("city")
    if not city:
        return "ERROR: no city set. Ask Ishan for his city, or tell him to set it in Settings → Connections."
    w = await asyncio.to_thread(I.weather, city, _cfg().get("temp_units", "fahrenheit"))
    return json.dumps(w)


async def t_check_email(args: dict, ctx: ToolContext) -> str:
    import integrations as I
    url, tok = _bridge()
    people = not args.get("include_automated", False)
    msgs = await asyncio.to_thread(I.gmail, url, tok, args.get("query") or "is:unread in:inbox newer_than:3d",
                                   int(args.get("limit") or 8), people)
    if not msgs:
        return "No matching emails from real people." if people else "No matching emails."
    return json.dumps(msgs)


async def t_read_planner(args: dict, ctx: ToolContext) -> str:
    import integrations as I
    links = _planner_links()
    if not links:
        return "ERROR: no study planner linked yet. Ishan can add his Google Sheets/Docs links in Settings → Connections."
    url, tok = _bridge()
    data = await asyncio.to_thread(I.planner, url, tok, links)
    today = dt.date.today().strftime("%A %d %B %Y")
    return f"Today is {today}.\n\n" + "\n\n".join(
        f"# {d['title']}\n{d.get('content') or 'ERROR: ' + d.get('error', '')}" for d in data)


async def t_daily_briefing(args: dict, ctx: ToolContext) -> str:
    """Gather everything for a briefing in one step (one Claude request instead of several)."""
    import integrations as I
    c = _cfg()
    parts = [f"Now: {dt.datetime.now().astimezone().strftime('%A %d %B %Y, %H:%M')}"]

    async def section(title, fn):
        try:
            parts.append(f"## {title}\n{await fn()}")
        except Exception as e:  # noqa: BLE001
            parts.append(f"## {title}\n(unavailable: {e})")

    if c.get("city"):
        await section("Weather", lambda: t_get_weather({}, ctx))
    await section("Top news", lambda: t_get_news({"limit": 5}, ctx))
    url, _ = _bridge()
    if url:
        await section("Unread email (last 2 days)", lambda: t_check_email({"query": "is:unread in:inbox newer_than:2d", "limit": 6}, ctx))
        if _planner_links():
            await section("Study planner", lambda: t_read_planner({}, ctx))
    w = RUNTIME.get("watcher")
    if w and c.get("messages_enabled"):
        parts.append(f"## Messages\n{w.held_count()} message(s) being held for later.")
    return "\n\n".join(parts)


async def t_held_messages(args: dict, ctx: ToolContext) -> str:
    w = RUNTIME.get("watcher")
    if not w or not _cfg().get("messages_enabled"):
        return "Message alerts are off. Ishan can turn them on in Settings → Connections."
    items = w.take_held()
    await ctx.send({"type": "messages_held", "count": 0})
    if not items:
        return "No messages are being held."
    return "These held messages have now been handed over and forgotten:\n" + "\n".join(
        f"- {m['from']}{' in ' + m['group'] if m['group'] else ''}: {m['text']}" for m in items)


async def t_set_focus(args: dict, ctx: ToolContext) -> str:
    w = RUNTIME.get("watcher")
    minutes = float(args.get("minutes") or 0)
    reason = args.get("reason") or "focus mode"
    if w:
        w.set_focus(minutes, reason)
    await ctx.send({"type": "focus", "minutes": minutes, "reason": reason})
    return f"Focus mode {'on for %d minutes' % minutes if minutes else 'off'}. Non-urgent messages will be held." if minutes \
        else "Focus mode off. Held messages will be delivered."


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
    _tool("open_url", "Open a specific web page. It appears inside Archi's screen panel when the site allows it, "
          "otherwise in Chrome beside Archi. Set `browser` only if Ishan names one. Never open a search-results page "
          "when he wants content: search first, then open the single best page.",
          {"url": {"type": "string"}, "browser": {"type": "string"}, "title": {"type": "string"}}, ["url"], t_open_url),
    _tool("show_on_screen",
          "Show written material on Archi's built-in screen (a panel beside him): practice problems, worked "
          "solutions, notes, study guides, outlines, tables, code. `content` is Markdown; write math in LaTeX "
          "with $...$ inline and $$...$$ for display. Put answers/solutions after a line containing only "
          "'---answers---' so they stay hidden until Ishan taps Show answers. Prefer this over opening a website "
          "when you can write the material yourself.",
          {"title": {"type": "string"}, "content": {"type": "string"}}, ["title", "content"], t_show_on_screen),
    _tool("sidebar_mode", "Dock Archi as a slim sidebar to the right of Chrome (on=true) or return to full size (on=false). "
          "Use for 'sidebar mode', 'go small', 'full size', 'expand'.",
          {"on": {"type": "boolean"}}, ["on"], t_sidebar_mode),
    _tool("open_application",
          "Open any app on Ishan's Mac by name. Loose names are fine ('Chrome', 'VS Code', 'Spotify', "
          "'settings', 'Word'); it finds the installed app. Use whenever he asks to open or launch an app.",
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
    _tool("look_at_screen",
          "Take a screenshot of Ishan's screen right now so you can see what he's looking at. Use whenever he refers "
          "to something on screen ('this', 'what am I looking at', 'help me with this question', 'read this').",
          {"question": {"type": "string"}}, [], t_look_at_screen),
    _tool("get_news", "Live news headlines from Google News and BBC. Optionally about a topic.",
          {"topic": {"type": "string"}, "limit": {"type": "integer", "minimum": 1, "maximum": 15}}, [], t_get_news),
    _tool("get_weather", "Current weather and today's forecast. Defaults to Ishan's saved city.",
          {"city": {"type": "string"}}, [], t_get_weather),
    _tool("check_email",
          "Search Ishan's Gmail (read-only). By default only emails from actual people are returned (newsletters, "
          "promotions, receipts and no-reply notifications are filtered out). Set include_automated=true ONLY when Ishan "
          "explicitly asks about automated mail (receipts, orders, a newsletter, a service). `query` uses Gmail search "
          "syntax; default is unread inbox mail from the last 3 days.",
          {"query": {"type": "string"}, "limit": {"type": "integer", "minimum": 1, "maximum": 20},
           "include_automated": {"type": "boolean"}}, [], t_check_email),
    _tool("read_planner", "Read Ishan's study planner (his linked Google Sheets/Docs) to answer questions about "
          "assignments, deadlines, exams and study plans.", {}, [], t_read_planner),
    _tool("daily_briefing", "Gather weather, top news, unread email, study planner and held messages in ONE call. "
          "Use for 'brief me', 'daily briefing', 'what's my day look like'.", {}, [], t_daily_briefing),
    _tool("held_messages", "Hand over any text messages that were held while Ishan was busy (they're forgotten afterwards).",
          {}, [], t_held_messages),
    _tool("set_focus", "Turn focus mode on for N minutes (non-urgent messages are held until it ends) or off with minutes=0.",
          {"minutes": {"type": "number", "minimum": 0}, "reason": {"type": "string"}}, ["minutes"], t_set_focus),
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
