"""MCP server exposing J.A.R.V.I.S.'s local tools to Claude Code (plan mode).

Claude Code launches this as a subprocess for each request. Approvals and HUD
events are relayed back to the J.A.R.V.I.S. server over localhost.
"""
from __future__ import annotations

import asyncio
import json
import os
import urllib.request

try:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP
except ModuleNotFoundError:  # mcp 2.x renamed it
    from mcp.server.mcpserver import MCPServer as FastMCP

import tools as T

URL = os.environ.get("JARVIS_URL", "http://127.0.0.1:7777")
TOKEN = os.environ.get("JARVIS_TOKEN", "")


def _post(path: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        URL + path, data=json.dumps({"token": TOKEN, **payload}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


async def _send(payload: dict) -> None:
    try:
        await asyncio.to_thread(_post, "/internal/event", {"payload": payload}, 10)
    except Exception:  # noqa: BLE001
        pass


async def _confirm(kind: str, detail: str, reason: str) -> bool:
    try:
        res = await asyncio.to_thread(
            _post, "/internal/confirm", {"kind": kind, "detail": detail, "reason": reason}, 320)
        return bool(res.get("approved"))
    except Exception:  # noqa: BLE001
        return False


CTX = T.ToolContext(_send, _confirm)
mcp = FastMCP("jarvis")


def _desc(name: str) -> str:
    return T.TOOLS[name]["schema"]["description"]


async def _call(name: str, args: dict) -> str:
    args = {k: v for k, v in args.items() if v is not None}
    err = T.validate_input(name, args)
    if err:
        return f"ERROR: {err}"
    return await T.TOOLS[name]["handler"](args, CTX)


@mcp.tool(description=_desc("system_status"))
async def system_status(include_processes: bool = False) -> str:
    return await _call("system_status", {"include_processes": include_processes})


@mcp.tool(description=_desc("get_datetime"))
async def get_datetime() -> str:
    return await _call("get_datetime", {})


@mcp.tool(description=_desc("open_url"))
async def open_url(url: str) -> str:
    return await _call("open_url", {"url": url})


@mcp.tool(description=_desc("open_application"))
async def open_application(name: str) -> str:
    return await _call("open_application", {"name": name})


@mcp.tool(description=_desc("run_shell_command"))
async def run_shell_command(command: str, reason: str) -> str:
    return await _call("run_shell_command", {"command": command, "reason": reason})


@mcp.tool(description=_desc("list_directory"))
async def list_directory(path: str | None = None) -> str:
    return await _call("list_directory", {"path": path})


@mcp.tool(description=_desc("read_file"))
async def read_file(path: str) -> str:
    return await _call("read_file", {"path": path})


@mcp.tool(description=_desc("write_file"))
async def write_file(path: str, content: str, reason: str) -> str:
    return await _call("write_file", {"path": path, "content": content, "reason": reason})


@mcp.tool(description=_desc("remember"))
async def remember(fact: str) -> str:
    return await _call("remember", {"fact": fact})


@mcp.tool(description=_desc("forget"))
async def forget(query: str) -> str:
    return await _call("forget", {"query": query})


@mcp.tool(description=_desc("set_timer"))
async def set_timer(seconds: int, label: str | None = None) -> str:
    return await _call("set_timer", {"seconds": seconds, "label": label})


if __name__ == "__main__":
    mcp.run()
