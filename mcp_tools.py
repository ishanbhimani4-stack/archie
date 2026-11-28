"""MCP relay exposing A.R.C.H.I.E.'s tools to Claude Code (plan mode).

Claude Code launches this for each request. Every tool call is forwarded to the
running ARCHIE server, which executes it with full context (approvals, message
watcher, focus mode, HUD events) and returns text or a screenshot.
"""
from __future__ import annotations

import asyncio
import json
import os
import urllib.request

import mcp.types as types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server

import tools as T

URL = os.environ.get("ARCHIE_URL", "http://127.0.0.1:7777")
TOKEN = os.environ.get("ARCHIE_TOKEN", "")

server = Server("archie")


def _post(path: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        URL + path, data=json.dumps({"token": TOKEN, **payload}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


@server.list_tools()
async def list_tools() -> list[types.Tool]:
    return [types.Tool(name=t["schema"]["name"], description=t["schema"]["description"],
                       inputSchema=t["schema"]["input_schema"]) for t in T.TOOLS.values()]


@server.call_tool()
async def call_tool(name: str, arguments: dict) -> list:
    try:
        res = await asyncio.to_thread(_post, "/internal/tool", {"name": name, "args": arguments or {}}, 330)
    except Exception as e:  # noqa: BLE001
        return [types.TextContent(type="text", text=f"ERROR: couldn't reach ARCHIE ({e})")]
    out: list = []
    if res.get("text"):
        out.append(types.TextContent(type="text", text=res["text"]))
    if res.get("image_b64"):
        out.append(types.ImageContent(type="image", data=res["image_b64"],
                                      mimeType=res.get("media_type", "image/jpeg")))
    return out or [types.TextContent(type="text", text="done")]


async def main() -> None:
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(main())
