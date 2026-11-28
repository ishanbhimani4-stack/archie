"""Started by the ARCHIE app (via launch.sh).

If ARCHIE is already running, just open its window. Otherwise start the server
in the background, fully detached, and exit at once, so the app icon never
hangs around as a "not responding" process.
"""
from __future__ import annotations

import os
import subprocess
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
PORT = int(os.environ.get("ARCHIE_PORT", 7777))


def running() -> bool:
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/usage", timeout=1.5)
        return True
    except Exception:  # noqa: BLE001
        return False


def main() -> None:
    server = str(HERE / "server.py")
    if running():
        subprocess.Popen([sys.executable, server, "--open-only", "--port", str(PORT)],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        return
    data = Path(os.environ.get("ARCHIE_HOME") or Path.home() / ".archie")
    if not data.exists() and (Path.home() / ".jarvis").exists():
        data = Path.home() / ".jarvis"  # server.py migrates it on first run
    data.mkdir(parents=True, exist_ok=True)
    log = open(data / "archie.log", "ab")
    subprocess.Popen([sys.executable, server, "--port", str(PORT)], cwd=str(HERE),
                     stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                     start_new_session=True)  # own session: survives the app quitting


if __name__ == "__main__":
    main()
