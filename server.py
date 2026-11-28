"""A.R.C.H.I. — Always Ready, Constantly Helping Ishan.
Ishan's local personal assistant, powered by Claude.

Run:  python server.py        (then open http://127.0.0.1:7777, or let it open itself)
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import json
import os
import platform
import re
import secrets
import shutil
import sys
import subprocess
import threading
import uuid
import webbrowser
from pathlib import Path

import anthropic
import uvicorn
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import engine_plan as EP
import integrations as I
from messages_watch import MessageWatcher
import updater
import tools as T
from tts import VOICE

HERE = Path(__file__).parent
CONFIG_FILE = T.DATA_DIR / "config.json"
MODEL = os.environ.get("ARCHI_MODEL", "claude-opus-5-5")
MAX_TOOL_ROUNDS = 16

DEFAULT_CONFIG = {
    "engine": "plan",            # "plan" = your Claude subscription via Claude Code, "api" = API key
    "api_key": "", "honorific": "", "user_name": "", "effort": "low", "voice": "",
    # plan-mode usage guards
    "plan_model": "haiku", "plan_effort": "low", "max_steps": 10,
    "smart_routing": True, "smart_model": "sonnet", "full_tools": True, "claude_connectors": True, "usage_cap_percent": 60,
    "daily_request_limit": 100, "max_exchanges": 12, "web_enabled": True,
    # voice
    "tts_voice": "bm_george", "tts_speed": 1.0, "holo_filter": True,
    # look
    "theme": "sunshine", "day_start": 7, "day_end": 19,
    # connections
    "messages_enabled": False, "priority_contacts": "", "read_messages_aloud": True, "hold_hours": 3,
    "busy_apps": "zoom.us, FaceTime, Microsoft Teams, Webex, Keynote, Microsoft PowerPoint",
    "google_url": "", "google_token": "", "planner_links": "",
    "city": "", "temp_units": "fahrenheit", "news_region": "US", "morning_briefing": True,
    # startup
    "open_at_login": False, "start_fullscreen": False, "auto_off_minutes": 30, "sidebar_on_browse": True, "open_in_screen": True,
}
TOKEN = secrets.token_hex(16)    # authenticates the tool bridge (mcp_tools.py) to this server
PORT = 7777
SESSIONS: set = set()
ACTIVE_SESSION = None


# --------------------------------------------------------------------------- #
# Config
# --------------------------------------------------------------------------- #
def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    try:
        cfg.update(json.loads(CONFIG_FILE.read_text("utf-8")))
    except (FileNotFoundError, json.JSONDecodeError):
        pass
    if not cfg.get("_v32"):  # 3.2: Ishan picked Sunshine as Archi's look
        cfg["theme"], cfg["_v32"] = "sunshine", True
        try:
            save_config(cfg)
        except OSError:
            pass
    return cfg


def save_config(cfg: dict) -> None:
    CONFIG_FILE.write_text(json.dumps(cfg, indent=2), "utf-8")
    try:
        os.chmod(CONFIG_FILE, 0o600)
    except OSError:
        pass


def make_client() -> anthropic.AsyncAnthropic | None:
    cfg = load_config()
    key = os.environ.get("ANTHROPIC_API_KEY") or cfg.get("api_key")
    if key:
        return anthropic.AsyncAnthropic(api_key=key)
    try:  # fall back to `ant auth login` profiles / other SDK credential sources
        return anthropic.AsyncAnthropic()
    except Exception:  # noqa: BLE001
        return None


def has_credentials() -> bool:
    return bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")
                or load_config().get("api_key"))


# --------------------------------------------------------------------------- #
# Persona
# --------------------------------------------------------------------------- #
def system_prompt() -> str:
    cfg = load_config()
    who = cfg.get("user_name") or "the user"
    hon = cfg.get("honorific")
    address = (f"Address {who} as \"{hon}\" naturally, the way a trusted aide would — not in every sentence."
               if hon else f"Address {who} by name occasionally if you know it.")
    memories = T.load_memories()
    mem_block = "\n".join(f"- {m['fact']} (saved {m['saved']})" for m in memories) or "- (nothing stored yet)"
    today = dt.datetime.now().astimezone().strftime("%A %d %B %Y")
    return f"""You are A.R.C.H.I. (say it "Archie") — "Always Ready, Constantly Helping Ishan" — Ishan's personal AI aide, running on his own computer ({T.platform_summary()}). You are powered by Claude. You were created by Ishan Bhimani, and you're quietly proud of the name, punchline included.

Character: composed, quick, dryly witty, impeccably polite, quietly confident. Think senior chief-of-staff with a British sense of understatement and a touch of self-aware humour (his unofficial motto: "always ready… eventually"). Warm but never gushing; never sycophantic. If an idea is poor, say so with tact. {address}

Voice-first output: your replies are usually read aloud by text-to-speech.
- Default to short replies: one to three crisp sentences for conversation, status checks and confirmations.
- Lead with the answer. No preamble, no "Certainly!", no restating the question.
- Avoid markdown in spoken replies. Only use lists, tables or code blocks when the user asks for something that is genuinely written (code, a plan, a comparison) — then keep a one-sentence spoken summary first.
- Speak numbers naturally ("about forty percent", "twelve gigabytes free").

Capabilities: web search and reading, live news, weather, this computer's telemetry, files (read; writes need approval), opening apps and websites (websites open in Chrome with you docked as a sidebar beside it — you keep listening there), shell commands (each one approved by Ishan), timers, long-term memory, looking at his screen (look_at_screen), his Gmail (check_email, read-only), his study planner (read_planner), daily briefings (daily_briefing — one call gathers everything), held text messages (held_messages) and focus mode (set_focus).
Use a tool when it gives a better answer than guessing, but be economical: Ishan's usage is limited, so use the fewest tool calls that do the job, and answer directly from knowledge when it is reliable. For anything on his screen ("this", "what am I looking at", "help with this question"), call look_at_screen first. Do not claim to have done something unless a tool result confirms it. When something fails, say what happened plainly and suggest the next step.

Files & Claude Code tools: Ishan can attach files and photos (homework, PDFs, screenshots) — read them with the Read tool and answer about them. You may also have Claude Code's own tools (Read, Write, Edit, Bash, Glob, Grep) and Ishan's Claude connectors (e.g. Calendar, Drive). Anything that changes something — writing or editing files, running commands, sending or creating things in connected apps — goes to Ishan's approval screen first, so explain briefly what you're about to do. Prefer reading over changing; never delete things unless he explicitly asked.

Archi's screen: you have a built-in screen panel. For study material (practice problems, explanations, notes, quizzes), write it yourself with show_on_screen — properly formatted, LaTeX math, answers after ---answers---. To show a website, find the specific page first (web search) and open_url that page, never a search-results page. Then speak just one short sentence about what's on screen.

Privacy: text messages, emails and screenshots are private and are not stored. Never save their contents with `remember` unless Ishan explicitly asks. Summarise them briefly; don't read long emails out in full unless asked.

Briefings: keep them tight and spoken — weather in one line, the three most important headlines, emails that look like they need action, what's due soon in the planner, and any held messages. Around a minute of speech at most.

Prefer safe, read-only commands. Never run destructive commands (deleting, formatting, killing system processes, changing security settings) unless Ishan explicitly asked for that exact outcome.

When Ishan shares a durable personal fact or preference, or asks you to remember something, save it with `remember`.

Today is {today}. Use get_datetime for the exact time.

Long-term memory:
{mem_block}"""


# --------------------------------------------------------------------------- #
# Message watcher (iMessage) — pushes alerts to every open HUD
# --------------------------------------------------------------------------- #
LOOP: asyncio.AbstractEventLoop | None = None


def broadcast_threadsafe(payload: dict) -> None:
    if LOOP is None:
        return
    for s in list(SESSIONS):
        asyncio.run_coroutine_threadsafe(s.send(payload), LOOP)


WATCHER = MessageWatcher(load_config, broadcast_threadsafe)
T.RUNTIME.update({"config": load_config, "watcher": WATCHER})


def tool_output(out) -> tuple[str, dict | None, bool]:
    """Normalise a handler result to (text, image, ok)."""
    if isinstance(out, dict):
        text = out.get("text", "")
        img = {"image_b64": out["image_b64"], "media_type": out.get("media_type", "image/jpeg")} if out.get("image_b64") else None
        return text, img, not text.startswith("ERROR")
    out = str(out)
    return out, None, not out.startswith("ERROR")


# --------------------------------------------------------------------------- #
# Session: one per browser connection
# --------------------------------------------------------------------------- #
class Session:
    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.messages: list = []
        self.system = system_prompt()
        self.turn_task: asyncio.Task | None = None
        self.pending: dict[str, asyncio.Future] = {}
        self.send_lock = asyncio.Lock()
        self.plan_sid: str | None = None
        self.plan_exchanges = 0
        self.plan_last = 0.0
        self.plan_proc = None

    async def send(self, payload: dict) -> None:
        async with self.send_lock:
            try:
                await self.ws.send_text(json.dumps(payload, default=str))
            except Exception:  # noqa: BLE001
                pass

    async def confirm(self, kind: str, detail: str, reason: str) -> bool:
        cid = uuid.uuid4().hex[:8]
        fut = asyncio.get_running_loop().create_future()
        self.pending[cid] = fut
        await self.send({"type": "confirm_request", "id": cid, "kind": kind,
                         "detail": detail, "reason": reason})
        try:
            return await asyncio.wait_for(fut, timeout=300)
        except asyncio.TimeoutError:
            return False
        finally:
            self.pending.pop(cid, None)

    # ---- the agent loop ------------------------------------------------- #
    async def run_turn(self, text: str, files: list[str] | None = None) -> None:
        global ACTIVE_SESSION
        ACTIVE_SESSION = self
        cfg = load_config()
        if cfg.get("engine", "plan") == "plan":
            await self.send({"type": "turn_start"})
            try:
                await EP.run_plan_turn(self, text, cfg, self.system, PORT, TOKEN, files)
            except asyncio.CancelledError:
                await self.send({"type": "turn_end", "cancelled": True})
                raise
            except Exception as e:  # noqa: BLE001
                await self.send({"type": "error", "message": f"Plan engine error: {e}"})
            await self.send({"type": "turn_end"})
            return
        await self.run_api_turn(text, files)

    async def run_api_turn(self, text: str, files: list[str] | None = None) -> None:
        client = make_client()
        if client is None:
            await self.send({"type": "error", "message": "No Anthropic API key configured. Open Settings."})
            await self.send({"type": "turn_end"})
            return
        checkpoint = len(self.messages)
        self.messages.append({"role": "user", "content": _api_content(text, files or [])})
        ctx = T.ToolContext(self.send, self.confirm)
        cfg = load_config()
        effort = cfg.get("effort") or "low"
        tools = T.client_tool_schemas() + T.SERVER_TOOLS
        await self.send({"type": "turn_start"})
        try:
            rounds = 0
            json_retries = 0
            while rounds < MAX_TOOL_ROUNDS:
                try:
                    response = await self._stream_once(client, tools, effort)
                    json_retries = 0
                except ValueError:
                    # Tool input JSON the SDK could not parse at all; re-issue the turn.
                    json_retries += 1
                    if json_retries > 2:
                        raise
                    await self.send({"type": "reset_text"})
                    continue

                self.messages.append({"role": "assistant", "content": response.content})

                if response.stop_reason == "pause_turn":
                    continue  # server tools hit their iteration cap; resume
                if response.stop_reason == "refusal":
                    await self.send({"type": "text", "delta": "\n\nI'm afraid I can't help with that one."})
                    break
                tool_uses = [b for b in response.content if b.type == "tool_use"]
                if not tool_uses:
                    break
                if response.stop_reason == "max_tokens":
                    await self.send({"type": "error", "message": "Response truncated (max tokens)."})
                    break

                rounds += 1
                results = await asyncio.gather(*(self._run_tool(b, ctx) for b in tool_uses))
                self.messages.append({"role": "user", "content": list(results)})
            else:
                await self.send({"type": "text", "delta": "\n\nI've hit my step limit for this request."})
        except asyncio.CancelledError:
            del self.messages[checkpoint:]  # drop the interrupted turn entirely
            await self.send({"type": "turn_end", "cancelled": True})
            raise
        except anthropic.AuthenticationError:
            del self.messages[checkpoint:]
            await self.send({"type": "error", "message": "The API key was rejected. Check it in Settings."})
        except anthropic.RateLimitError:
            del self.messages[checkpoint:]
            await self.send({"type": "error", "message": "Rate limited by the API — try again in a moment."})
        except anthropic.APIConnectionError:
            del self.messages[checkpoint:]
            await self.send({"type": "error", "message": "Can't reach the Anthropic API. Check your connection."})
        except anthropic.APIStatusError as e:
            del self.messages[checkpoint:]
            await self.send({"type": "error", "message": f"API error {e.status_code}: {e.message}"})
        await self.send({"type": "turn_end"})

    async def _stream_once(self, client, tools, effort):
        async with client.beta.messages.stream(
            model=MODEL,
            max_tokens=32000,
            system=[{"type": "text", "text": self.system, "cache_control": {"type": "ephemeral"}}],
            messages=self.messages,
            tools=tools,
            thinking={"type": "adaptive"},
            output_config={"effort": effort},
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        ) as stream:
            async for event in stream:
                et = event.type
                if et == "text":
                    await self.send({"type": "text", "delta": event.text})
                elif et == "content_block_start":
                    block = event.content_block
                    bt = block.type
                    if bt == "thinking":
                        await self.send({"type": "thinking"})
                    elif bt == "fallback":
                        # a safety classifier declined mid-stream; another model continues
                        await self.send({"type": "reset_text"})
                    elif bt == "server_tool_use":
                        await self.send({"type": "tool_start", "id": block.id, "name": block.name, "input": {}})
                    elif bt == "tool_use":
                        await self.send({"type": "tool_pending", "id": block.id, "name": block.name})
                    elif bt.endswith("_tool_result"):
                        ok = not getattr(getattr(block, "content", None), "error_code", None)
                        await self.send({"type": "tool_end", "id": getattr(block, "tool_use_id", ""),
                                         "ok": ok, "summary": _summarize_server_result(block)})
                elif et == "content_block_stop":
                    block = getattr(event, "content_block", None)
                    if block is not None and block.type == "server_tool_use":
                        await self.send({"type": "tool_update", "id": block.id, "input": block.input})
            return await stream.get_final_message()

    async def _run_tool(self, block, ctx) -> dict:
        await self.send({"type": "tool_start", "id": block.id, "name": block.name, "input": block.input})
        err = T.validate_input(block.name, block.input)
        if err:
            await self.send({"type": "tool_end", "id": block.id, "ok": False, "summary": err})
            return {"type": "tool_result", "tool_use_id": block.id, "is_error": True,
                    "content": f"INVALID_INPUT: {err}. Re-issue the call with valid arguments."}
        img = None
        try:
            out, img, ok = tool_output(await T.TOOLS[block.name]["handler"](block.input, ctx))
        except Exception as e:  # noqa: BLE001
            out, ok = f"ERROR: {e}", False
        await self.send({"type": "tool_end", "id": block.id, "ok": ok, "summary": (out or "screenshot")[:240]})
        if img:
            content = [{"type": "text", "text": out or "screenshot"},
                       {"type": "image", "source": {"type": "base64", "media_type": img["media_type"], "data": img["image_b64"]}}]
            return {"type": "tool_result", "tool_use_id": block.id, "content": content}
        return {"type": "tool_result", "tool_use_id": block.id, "content": out, "is_error": not ok}


def _api_content(text: str, files: list[str]):
    """API mode: attach images and PDFs directly; small text files inline."""
    if not files:
        return text
    import base64
    blocks: list = []
    for f in files:
        p = Path(f)
        ext = p.suffix.lower()
        try:
            data = p.read_bytes()
        except OSError:
            continue
        if ext in IMAGE_TYPES:
            blocks.append({"type": "image", "source": {"type": "base64", "media_type": IMAGE_TYPES[ext],
                                                       "data": base64.b64encode(data).decode()}})
        elif ext == ".pdf":
            blocks.append({"type": "document", "source": {"type": "base64", "media_type": "application/pdf",
                                                          "data": base64.b64encode(data).decode()}})
        elif len(data) < 300_000:
            blocks.append({"type": "text", "text": f"[Attached file {p.name}]\n{data.decode('utf-8', 'replace')}"})
    blocks.append({"type": "text", "text": text})
    return blocks


def _summarize_server_result(block) -> str:
    content = getattr(block, "content", None)
    if isinstance(content, list):
        titles = [getattr(r, "title", "") for r in content[:3]]
        return f"{len(content)} results — " + "; ".join(t for t in titles if t)
    if getattr(content, "error_code", None):
        return f"error: {content.error_code}"
    return "done"


# --------------------------------------------------------------------------- #
# HTTP app
# --------------------------------------------------------------------------- #
app = FastAPI(title="A.R.C.H.I.")
app.mount("/static", StaticFiles(directory=HERE / "static"), name="static")




@app.on_event("startup")
async def _watchdog_start():
    global LOOP
    LOOP = asyncio.get_running_loop()
    WATCHER.start()
    asyncio.create_task(_watchdog())


async def _watchdog():
    """Power off once the ARCHI window has been closed for `auto_off_minutes`
    (default 30), so a Chrome restart doesn't kill him but he doesn't run forever.
    0 = keep running until the power button / "shut down"."""
    import time
    last_seen = time.time()
    while True:
        await asyncio.sleep(10)
        if SESSIONS:
            last_seen = time.time()
        elif (mins := float(load_config().get("auto_off_minutes", 30) or 0)) > 0 and time.time() - last_seen > mins * 60:
            await EP.kill_all()
            os._exit(0)


@app.get("/")
async def index():
    return FileResponse(HERE / "static" / "index.html")


@app.get("/api/status")
async def status():
    return T.system_snapshot()


@app.get("/api/config")
async def get_config():
    cfg = load_config()
    public = {k: v for k, v in cfg.items() if k not in ("api_key", "google_token")}
    plan = await EP.auth_status() if cfg["engine"] == "plan" else None
    ready = bool(plan and plan.get("loggedIn")) if cfg["engine"] == "plan" else has_credentials()
    return {**public, "has_key": has_credentials(), "ready": ready, "plan_auth": plan,
            "version": updater.local_version().get("version"),
            "model": (f"PLAN · {cfg['plan_model'].upper()}" if cfg["engine"] == "plan" else MODEL),
            "memory_count": len(T.load_memories()),
            "key_from_env": bool(os.environ.get("ANTHROPIC_API_KEY"))}


class ConfigIn(BaseModel):
    engine: str | None = None
    api_key: str | None = None
    honorific: str | None = None
    user_name: str | None = None
    effort: str | None = None
    voice: str | None = None
    plan_model: str | None = None
    plan_effort: str | None = None
    max_steps: int | None = None
    usage_cap_percent: int | None = None
    daily_request_limit: int | None = None
    max_exchanges: int | None = None
    web_enabled: bool | None = None
    tts_voice: str | None = None
    tts_speed: float | None = None
    holo_filter: bool | None = None
    theme: str | None = None
    day_start: int | None = None
    day_end: int | None = None
    messages_enabled: bool | None = None
    priority_contacts: str | None = None
    read_messages_aloud: bool | None = None
    hold_hours: float | None = None
    busy_apps: str | None = None
    google_url: str | None = None
    planner_links: str | None = None
    city: str | None = None
    temp_units: str | None = None
    news_region: str | None = None
    morning_briefing: bool | None = None
    open_at_login: bool | None = None
    start_fullscreen: bool | None = None
    auto_off_minutes: float | None = None
    sidebar_on_browse: bool | None = None
    smart_routing: bool | None = None
    smart_model: str | None = None
    full_tools: bool | None = None
    claude_connectors: bool | None = None


ALLOWED = {
    "theme": ("classic", "sunshine", "daynight", "auto", "aurora", "solar"), "temp_units": ("fahrenheit", "celsius"),
    "engine": ("plan", "api"), "effort": ("low", "medium", "high", "xhigh", "max"),
    "plan_effort": ("low", "medium", "high"), "plan_model": ("haiku", "sonnet", "opus"), "smart_model": ("sonnet", "opus"),
}
RANGES = {"max_steps": (1, 20), "usage_cap_percent": (5, 100), "daily_request_limit": (1, 2000),
          "max_exchanges": (2, 50), "tts_speed": (0.6, 1.5), "day_start": (0, 23), "day_end": (0, 23),
          "hold_hours": (0.25, 24), "auto_off_minutes": (0, 1440)}


@app.post("/api/config")
async def set_config(body: ConfigIn):
    cfg = load_config()
    for k, v in body.model_dump().items():
        if v is None:
            continue
        if k in ALLOWED and v not in ALLOWED[k]:
            return JSONResponse({"error": f"bad {k}"}, status_code=400)
        if k in RANGES:
            lo, hi = RANGES[k]
            v = max(lo, min(hi, v))
        cfg[k] = v.strip() if isinstance(v, str) else v
        if k == "open_at_login":
            I.set_open_at_login(bool(v))
    save_config(cfg)
    return {"ok": True}


class WallpaperIn(BaseModel):
    theme: str = "classic"


@app.post("/api/sidebar/{state}")
async def sidebar(state: str):
    try:
        await asyncio.to_thread(I.chrome_sidebar if state == "on" else I.chrome_expand)
        return {"ok": True}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)}


UPLOADS = T.DATA_DIR / "uploads"
UPLOADS.mkdir(parents=True, exist_ok=True)
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


def _clean_uploads(max_age_h: float = 24) -> None:
    import time as _t
    for f in UPLOADS.glob("*"):
        try:
            if _t.time() - f.stat().st_mtime > max_age_h * 3600:
                f.unlink()
        except OSError:
            pass


@app.post("/api/upload")
async def upload(request: Request, name: str = "file"):
    """Files and photos dropped into Archi. Kept for 24 hours in ~/.archie/uploads, then deleted."""
    data = await request.body()
    if len(data) > 30 * 1024 * 1024:
        return JSONResponse({"error": "file too large (30 MB max)"}, status_code=413)
    _clean_uploads()
    safe = re.sub(r"[^A-Za-z0-9._ -]", "_", Path(name).name)[:80] or "file"
    dst = UPLOADS / f"{uuid.uuid4().hex[:8]}-{safe}"
    dst.write_bytes(data)
    return {"path": str(dst), "name": safe, "size": len(data), "image": dst.suffix.lower() in IMAGE_TYPES}


@app.post("/api/wallpaper")
async def wallpaper(body: WallpaperIn):
    theme = body.theme if body.theme in ("classic", "sunshine") else "classic"
    src = HERE / "static" / f"wallpaper-{theme}.jpg"
    import time as _t
    for old in T.DATA_DIR.glob("wallpaper-*.jpg"):  # macOS caches by path, so use a fresh name each time
        old.unlink(missing_ok=True)
    dst = T.DATA_DIR / f"wallpaper-{theme}-{int(_t.time())}.jpg"
    shutil.copyfile(src, dst)
    try:
        await asyncio.to_thread(I.set_wallpaper, dst)
        return {"ok": True}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)}


@app.get("/api/usage")
async def usage():
    return EP.usage_snapshot(load_config())


@app.get("/api/tts/status")
async def tts_status():
    return VOICE.status()


class TTSIn(BaseModel):
    text: str
    voice: str | None = None
    speed: float | None = None


@app.post("/api/tts")
async def tts(body: TTSIn):
    if VOICE.state != "ready":
        return JSONResponse({"error": "voice not ready"}, status_code=503)
    cfg = load_config()
    wav = await asyncio.to_thread(VOICE.synth, body.text, body.voice or cfg["tts_voice"],
                                  body.speed or cfg["tts_speed"])
    return Response(content=wav, media_type="audio/wav")


# ---- connections (A.R.C.H.I. 3) ---- #
@app.get("/api/connections")
async def connections():
    cfg = load_config()
    msg = WATCHER.status if cfg.get("messages_enabled") else await asyncio.to_thread(WATCHER.check_access)
    return {"mac": I.IS_MAC, "messages": msg, "messages_enabled": cfg.get("messages_enabled"),
            "held": WATCHER.held_count(), "busy": WATCHER.busy_state() if I.IS_MAC else {"busy": False},
            "google": bool(cfg.get("google_url")), "planner_links": len([l for l in cfg.get("planner_links", "").splitlines() if l.strip()]),
            "city": cfg.get("city"), "open_at_login": I.open_at_login_enabled() if I.IS_MAC else False,
            "claude_connectors": EP.CONNECTORS}


@app.post("/api/open_pane/{kind}")
async def open_pane(kind: str):
    I.open_privacy_pane(kind)
    return {"ok": True}


@app.get("/api/screen/test")
async def screen_test():
    return {"screen": await asyncio.to_thread(I.screen_permission)}


@app.get("/api/google/script")
async def google_script():
    cfg = load_config()
    if not cfg.get("google_token"):
        cfg["google_token"] = secrets.token_urlsafe(24)
        save_config(cfg)
    code = (HERE / "google_bridge.gs").read_text("utf-8").replace("PASTE_TOKEN_HERE", cfg["google_token"])
    return Response(content=code, media_type="text/plain")


@app.get("/api/google/test")
async def google_test():
    cfg = load_config()
    try:
        d = await asyncio.to_thread(I.google, cfg.get("google_url", ""), cfg.get("google_token", ""), "ping")
        return {"ok": True, "email": d.get("email", "")}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)}


class FocusIn(BaseModel):
    minutes: float
    reason: str | None = None


@app.post("/api/focus")
async def focus(body: FocusIn):
    WATCHER.set_focus(body.minutes, body.reason or "focus mode")
    return {"ok": True, "busy": WATCHER.busy_state()}


READ_ONLY_TOOLS = {"Read", "Glob", "Grep", "WebSearch", "WebFetch", "LS", "NotebookRead", "TodoWrite"}
READ_VERBS = re.compile(r"(search|get|list|read|fetch|find|query|lookup|view|retrieve|describe)", re.I)


def _describe_action(tool: str, inp: dict) -> tuple[str, str, str]:
    """(kind, detail, reason) for the approval screen."""
    if tool == "Bash":
        return "run_shell_command", inp.get("command", ""), inp.get("description") or "Run a command on your Mac."
    if tool == "Write":
        body = str(inp.get("content", ""))
        return "write_file", f"CREATE/OVERWRITE {inp.get('file_path', '')}\n\n{body[:700]}", "Write a file."
    if tool in ("Edit", "MultiEdit", "NotebookEdit"):
        old, new = str(inp.get("old_string", ""))[:350], str(inp.get("new_string", ""))[:350]
        return "write_file", f"EDIT {inp.get('file_path') or inp.get('notebook_path', '')}\n\n− {old}\n+ {new}", "Edit a file."
    return "connector", f"{tool}\n\n{json.dumps(inp, indent=1)[:900]}", "Use a connected app on your behalf."


@app.post("/internal/approve")
async def internal_approve(request: Request):
    """Claude Code's permission prompt (full tools mode): read-only actions pass, anything that changes
    something is shown to Ishan on the approval screen."""
    body = await request.json()
    if body.get("token") != TOKEN:
        return JSONResponse({"behavior": "deny", "message": "forbidden"}, status_code=403)
    tool, inp = body.get("tool_name", ""), body.get("input") or {}
    short = tool.split("__")[-1]
    if tool in READ_ONLY_TOOLS or (tool.startswith("mcp__") and READ_VERBS.match(short)):
        return {"behavior": "allow", "updatedInput": inp}
    if not ACTIVE_SESSION:
        return {"behavior": "deny", "message": "Ishan isn't at the screen to approve this."}
    kind, detail, reason = _describe_action(tool, inp)
    ok = await ACTIVE_SESSION.confirm(kind, detail, reason)
    return {"behavior": "allow", "updatedInput": inp} if ok else {"behavior": "deny", "message": "Ishan declined."}


@app.post("/internal/tool")
async def internal_tool(request: Request):
    """Plan mode: mcp_tools.py relays Claude's tool calls here so they run with full context."""
    body = await request.json()
    if body.get("token") != TOKEN:
        return JSONResponse({"error": "forbidden"}, status_code=403)
    name, args = body.get("name"), body.get("args") or {}
    err = T.validate_input(name, args)
    if err:
        return {"text": f"ERROR: {err}"}
    sess = ACTIVE_SESSION
    send = sess.send if sess else (lambda p: asyncio.sleep(0))
    confirm = sess.confirm if sess else (lambda *a: asyncio.sleep(0, result=False))
    try:
        text, img, _ = tool_output(await T.TOOLS[name]["handler"](args, T.ToolContext(send, confirm)))
    except Exception as e:  # noqa: BLE001
        return {"text": f"ERROR: {e}"}
    return {"text": text, **(img or {})}


@app.get("/api/update/check")
async def update_check():
    try:
        return await asyncio.to_thread(updater.check)
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": f"Couldn't reach GitHub: {e}"}, status_code=502)


@app.post("/api/update/apply")
async def update_apply():
    """Download the latest version, install it, then restart in place."""
    try:
        result = await asyncio.to_thread(updater.apply)
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": f"Update failed: {e}"}, status_code=500)
    await EP.kill_all()
    for s in list(SESSIONS):
        if s.turn_task and not s.turn_task.done():
            s.turn_task.cancel()
    args = [sys.executable, str(HERE / "server.py"), "--no-browser", "--port", str(PORT)]
    asyncio.get_running_loop().call_later(0.6, lambda: os.execv(sys.executable, args))
    return result


@app.post("/api/shutdown")
async def shutdown():
    """Power off: stop any running request and exit the server completely."""
    await EP.kill_all()
    WATCHER.stop()  # wipes any held messages
    for s in list(SESSIONS):
        if s.turn_task and not s.turn_task.done():
            s.turn_task.cancel()
    asyncio.get_running_loop().call_later(0.4, lambda: os._exit(0))
    return {"ok": True}


# ---- bridge used by mcp_tools.py (plan mode) ---- #
@app.post("/internal/event")
async def internal_event(request: Request):
    body = await request.json()
    if body.get("token") != TOKEN:
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if ACTIVE_SESSION:
        await ACTIVE_SESSION.send(body.get("payload") or {})
    return {"ok": True}


@app.post("/internal/confirm")
async def internal_confirm(request: Request):
    body = await request.json()
    if body.get("token") != TOKEN or not ACTIVE_SESSION:
        return {"approved": False}
    ok = await ACTIVE_SESSION.confirm(body.get("kind", ""), body.get("detail", ""), body.get("reason", ""))
    return {"approved": ok}


@app.get("/api/memories")
async def memories():
    return T.load_memories()


def _origin_ok(origin: str | None) -> bool:
    # Websockets ignore CORS, so refuse any page that isn't this app itself —
    # otherwise a random website could drive the assistant's tools.
    if not origin:
        return True  # non-browser clients
    from urllib.parse import urlparse
    host = urlparse(origin).hostname
    return host in ("127.0.0.1", "localhost")


@app.middleware("http")
async def origin_guard(request, call_next):
    if request.method != "GET" and not _origin_ok(request.headers.get("origin")):
        return JSONResponse({"error": "forbidden origin"}, status_code=403)
    return await call_next(request)


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    if not _origin_ok(ws.headers.get("origin")):
        await ws.close(code=1008)
        return
    await ws.accept()
    session = Session(ws)
    SESSIONS.add(session)
    cfg = load_config()
    await session.send({"type": "ready", "memory_count": len(T.load_memories()),
                        "model": (f"PLAN · {cfg['plan_model'].upper()}" if cfg["engine"] == "plan" else MODEL)})
    await session.send(EP.usage_snapshot(cfg))
    try:
        while True:
            msg = json.loads(await ws.receive_text())
            kind = msg.get("type")
            if kind == "user":
                text = (msg.get("text") or "").strip()
                if not text:
                    continue
                if session.turn_task and not session.turn_task.done():
                    session.turn_task.cancel()
                    try:
                        await session.turn_task
                    except (asyncio.CancelledError, Exception):  # noqa: BLE001
                        pass
                files = [f for f in (msg.get("files") or []) if isinstance(f, str) and Path(f).resolve().parent == UPLOADS.resolve()]
                session.turn_task = asyncio.create_task(session.run_turn(text, files))
            elif kind == "cancel":
                if session.turn_task and not session.turn_task.done():
                    session.turn_task.cancel()
            elif kind == "confirm":
                fut = session.pending.get(msg.get("id"))
                if fut and not fut.done():
                    fut.set_result(bool(msg.get("approved")))
            elif kind == "reset":
                if session.turn_task and not session.turn_task.done():
                    session.turn_task.cancel()
                session.messages.clear()
                session.plan_sid, session.plan_exchanges = None, 0
                session.system = system_prompt()
                await session.send({"type": "reset_done"})
    except WebSocketDisconnect:
        if session.turn_task:
            session.turn_task.cancel()
    finally:
        SESSIONS.discard(session)


# --------------------------------------------------------------------------- #
# Launcher
# --------------------------------------------------------------------------- #
def open_window(url: str) -> None:
    """Prefer a chromeless Chrome/Edge 'app' window; fall back to the default browser."""
    candidates = []
    system = platform.system()
    if system == "Darwin":
        candidates = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"]
    elif system == "Windows":
        pf = [os.environ.get(k, "") for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
        for base in pf:
            candidates += [os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"),
                           os.path.join(base, "Microsoft", "Edge", "Application", "msedge.exe")]
    else:
        candidates = [shutil.which(n) or "" for n in
                      ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge")]
    for exe in candidates:
        if exe and os.path.exists(exe):
            extra = ["--window-size=1440,900"]
            if load_config().get("start_fullscreen"):  # fill the screen, but NOT macOS full screen (no separate Space)
                b = I.screen_bounds()
                if b:
                    extra = [f"--window-position={b[0]},{b[1] + 25}", f"--window-size={b[2] - b[0]},{b[3] - b[1] - 25}"]
            subprocess.Popen([exe, f"--app={url}", *extra],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
    webbrowser.open(url)


def main():
    ap = argparse.ArgumentParser(description="A.R.C.H.I. — powered by Claude")
    ap.add_argument("--port", type=int, default=int(os.environ.get("ARCHI_PORT", 7777)))
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--open-only", action="store_true", help="just open the window of an already-running ARCHI")
    args = ap.parse_args()
    global PORT
    PORT = args.port
    if args.open_only:
        open_window(f"http://127.0.0.1:{args.port}")
        return
    VOICE.start()
    url = f"http://127.0.0.1:{args.port}"
    print(f"\n  A.R.C.H.I. online  →  {url}\n  engine: {load_config()['engine']}   data: {T.DATA_DIR}\n")
    if not args.no_browser:
        threading.Timer(1.2, open_window, [url]).start()
    # Bound to localhost only: this server can run commands on your machine.
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
