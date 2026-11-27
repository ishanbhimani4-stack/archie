"""One-click updates from JARVIS's GitHub repository.

Checks version.json on GitHub, downloads the latest code, copies it over this
installed copy, installs any new Python packages, then restarts in place.
Your settings, memories and sign-in live in ~/.jarvis and are never touched.
"""
from __future__ import annotations

import hashlib
import io
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent


def local_version() -> dict:
    try:
        return json.loads((HERE / "version.json").read_text("utf-8"))
    except Exception:  # noqa: BLE001
        return {"version": "0.0.0", "repo": "ishanbhimani4-stack/jarvis", "branch": "main"}


def _vt(v: str) -> tuple:
    out = []
    for part in str(v).split(".")[:3]:
        digits = "".join(ch for ch in part if ch.isdigit())
        out.append(int(digits or 0))
    return tuple(out + [0] * (3 - len(out)))


def _get(url: str, timeout: float, accept: str | None = None) -> bytes:
    headers = {"User-Agent": "jarvis-updater", "Cache-Control": "no-cache"}
    if accept:
        headers["Accept"] = accept
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as r:
        return r.read()


def check() -> dict:
    loc = local_version()
    repo, branch = loc["repo"], loc.get("branch", "main")
    try:  # GitHub API: always fresh
        raw = _get(f"https://api.github.com/repos/{repo}/contents/version.json?ref={branch}", 15,
                   accept="application/vnd.github.raw")
    except Exception:  # noqa: BLE001 — fall back to the raw CDN (may lag a few minutes)
        raw = _get(f"https://raw.githubusercontent.com/{repo}/{branch}/version.json?t={int(time.time())}", 15)
    remote = json.loads(raw)
    return {"current": loc["version"], "latest": remote.get("version", "0.0.0"),
            "available": _vt(remote.get("version", "0")) > _vt(loc["version"]),
            "notes": remote.get("notes", ""), "repo": repo}


def _digest(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest() if p.exists() else ""


def _safe_extract(tf: tarfile.TarFile, dest: str) -> None:
    try:
        tf.extractall(dest, filter="data")
        return
    except TypeError:  # very old Python without extraction filters
        pass
    root = Path(dest).resolve()
    for m in tf.getmembers():
        target = (root / m.name).resolve()
        if not str(target).startswith(str(root)) or m.issym() or m.islnk() or m.isdev():
            raise RuntimeError(f"unsafe path in update archive: {m.name}")
    tf.extractall(dest)


def apply() -> dict:
    loc = local_version()
    repo, branch = loc["repo"], loc.get("branch", "main")
    data = _get(f"https://codeload.github.com/{repo}/tar.gz/refs/heads/{branch}", 180)
    req_before = _digest(HERE / "requirements.txt")
    voice_before = _digest(HERE / "requirements-voice.txt")

    with tempfile.TemporaryDirectory() as td:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tf:
            _safe_extract(tf, td)
        roots = [p for p in Path(td).iterdir() if p.is_dir()]
        if len(roots) != 1 or not (roots[0] / "server.py").exists() or not (roots[0] / "version.json").exists():
            raise RuntimeError("downloaded update doesn't look like JARVIS")
        shutil.copytree(roots[0], HERE, dirs_exist_ok=True, copy_function=shutil.copyfile,
                        ignore=shutil.ignore_patterns(".git", ".github", "__pycache__", "*.pyc", ".venv"))

    log = []
    if _digest(HERE / "requirements.txt") != req_before:
        r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-r", str(HERE / "requirements.txt")],
                           capture_output=True, text=True)
        log.append("core packages updated" if r.returncode == 0 else f"package update failed: {r.stderr[-300:]}")
    if _digest(HERE / "requirements-voice.txt") != voice_before:
        r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-r", str(HERE / "requirements-voice.txt")],
                           capture_output=True, text=True)
        log.append("voice packages updated" if r.returncode == 0 else "voice packages couldn't update (system voice still works)")
    return {"ok": True, "version": local_version()["version"], "log": log}
