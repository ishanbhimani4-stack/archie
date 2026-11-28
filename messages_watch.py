"""iMessage / SMS watcher for A.R.C.H.I.E. (macOS).

Privacy design:
  • Reads ~/Library/Messages/chat.db READ-ONLY, only messages that arrive
    while ARCHIE is running (it starts from "now", never your history).
  • Message text lives in memory only. Nothing is written to disk or logged.
  • Messages held for later are wiped once delivered, after `hold_hours`,
    or when ARCHIE shuts down.
  • Deciding "tell Ishan now or later" happens locally with simple rules,
    using none of your Claude plan. Message text only goes to Claude if you
    ask ARCHIE about your messages.
"""
from __future__ import annotations

import glob
import re
import sqlite3
import threading
import time
from collections import deque
from pathlib import Path
from typing import Callable

import integrations as I

CHAT_DB = Path.home() / "Library/Messages/chat.db"
AB_GLOB = str(Path.home() / "Library/Application Support/AddressBook/**/AddressBook-v22.abcddb")
URGENT = re.compile(r"\b(urgent|emergency|asap|call me|call back|911|hospital|help me|right now|important)\b", re.I)
DEFAULT_BUSY_APPS = "zoom.us, FaceTime, Microsoft Teams, Webex, Keynote, Microsoft PowerPoint"


def decode_attributed_body(blob: bytes | None) -> str | None:
    """Extract plain text from the NSAttributedString blob newer macOS stores."""
    if not blob:
        return None
    i = blob.find(b"NSString")
    if i < 0:
        return None
    j = blob.find(b"\x2b", i)  # '+' precedes the length-prefixed UTF-8 text
    if j < 0:
        return None
    j += 1
    n = blob[j]
    j += 1
    if n == 0x81:
        n = int.from_bytes(blob[j:j + 2], "little")
        j += 2
    elif n == 0x82:
        n = int.from_bytes(blob[j:j + 3], "little")
        j += 3
    elif n == 0x83:
        n = int.from_bytes(blob[j:j + 4], "little")
        j += 4
    text = blob[j:j + n].decode("utf-8", "replace")
    return text or None


def _norm(handle: str) -> str:
    if "@" in handle:
        return handle.lower().strip()
    digits = re.sub(r"\D", "", handle)
    return digits[-10:]


class MessageWatcher:
    def __init__(self, get_config: Callable[[], dict], notify: Callable[[dict], None]):
        self.get_config = get_config
        self.notify = notify          # sends a payload to the HUD
        self.held: deque = deque()    # in-memory only
        self.last_rowid: int | None = None
        self.contacts: dict[str, str] = {}
        self.contacts_loaded = 0.0
        self.manual_focus_until = 0.0
        self.manual_focus_reason = ""
        self.status = "off"           # off | ok | no_access | unsupported
        self._was_busy = False
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    # ---------------- lifecycle ----------------
    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self.clear()

    def clear(self) -> None:
        with self._lock:
            self.held.clear()

    # ---------------- access ----------------
    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(f"file:{CHAT_DB}?mode=ro", uri=True, timeout=2)

    def check_access(self) -> str:
        if not I.IS_MAC:
            return "unsupported"
        try:
            with self._connect() as c:
                c.execute("SELECT MAX(ROWID) FROM message").fetchone()
            return "ok"
        except Exception:  # noqa: BLE001
            return "no_access"

    def _load_contacts(self) -> None:
        names: dict[str, str] = {}
        for db in glob.glob(AB_GLOB, recursive=True):
            try:
                with sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2) as c:
                    q_phone = ("SELECT r.ZFIRSTNAME, r.ZLASTNAME, r.ZORGANIZATION, p.ZFULLNUMBER "
                               "FROM ZABCDRECORD r JOIN ZABCDPHONENUMBER p ON p.ZOWNER = r.Z_PK")
                    q_mail = ("SELECT r.ZFIRSTNAME, r.ZLASTNAME, r.ZORGANIZATION, e.ZADDRESS "
                              "FROM ZABCDRECORD r JOIN ZABCDEMAILADDRESS e ON e.ZOWNER = r.Z_PK")
                    for q in (q_phone, q_mail):
                        for first, last, org, handle in c.execute(q):
                            name = " ".join(x for x in (first, last) if x) or org
                            if name and handle:
                                names[_norm(handle)] = name
            except Exception:  # noqa: BLE001
                continue
        self.contacts = names
        self.contacts_loaded = time.time()

    def _name(self, handle: str | None) -> str:
        if not handle:
            return "Someone"
        return self.contacts.get(_norm(handle)) or handle

    # ---------------- busy logic ----------------
    def set_focus(self, minutes: float, reason: str = "") -> None:
        self.manual_focus_until = time.time() + max(0, minutes) * 60
        self.manual_focus_reason = reason

    def busy_state(self) -> dict:
        cfg = self.get_config()
        if time.time() < self.manual_focus_until:
            return {"busy": True, "why": self.manual_focus_reason or "focus mode", "in_call": False,
                    "until": self.manual_focus_until}
        if I.macos_focus_on():
            return {"busy": True, "why": "a macOS Focus is on", "in_call": False}
        app = I.frontmost_app()
        busy_apps = [a.strip().lower() for a in (cfg.get("busy_apps") or DEFAULT_BUSY_APPS).split(",") if a.strip()]
        if app and app.lower() in busy_apps:
            call = app.lower() in ("zoom.us", "facetime", "microsoft teams", "webex")
            return {"busy": True, "why": f"you're in {app}", "in_call": call}
        return {"busy": False, "why": "", "in_call": False}

    def _priority(self, name: str, handle: str, text: str) -> bool:
        cfg = self.get_config()
        vips = [v.strip().lower() for v in (cfg.get("priority_contacts") or "").split(",") if v.strip()]
        who = f"{name} {handle}".lower()
        return any(v in who for v in vips) or bool(URGENT.search(text or ""))

    # ---------------- main loop ----------------
    def _loop(self) -> None:
        while not self._stop.is_set():
            cfg = self.get_config()
            if not cfg.get("messages_enabled"):
                self.status = "off"
                self.last_rowid = None
                self.clear()
                self._stop.wait(3)
                continue
            if not I.IS_MAC:
                self.status = "unsupported"
                self._stop.wait(30)
                continue
            try:
                self._poll(cfg)
                self.status = "ok"
            except sqlite3.OperationalError:
                self.status = "no_access"
                self._stop.wait(10)
                continue
            except Exception:  # noqa: BLE001
                pass
            self._expire(cfg)
            self._maybe_release()
            self._stop.wait(4)

    def _poll(self, cfg: dict) -> None:
        if time.time() - self.contacts_loaded > 1800:
            self._load_contacts()
        with self._connect() as c:
            if self.last_rowid is None:  # start from now; never read old history
                self.last_rowid = c.execute("SELECT IFNULL(MAX(ROWID),0) FROM message").fetchone()[0]
                return
            rows = c.execute(
                "SELECT m.ROWID, m.text, m.attributedBody, m.is_from_me, h.id, c.display_name, "
                "IFNULL(m.associated_message_type,0), IFNULL(m.item_type,0) "
                "FROM message m LEFT JOIN handle h ON m.handle_id = h.ROWID "
                "LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID "
                "LEFT JOIN chat c ON c.ROWID = cmj.chat_id "
                "WHERE m.ROWID > ? ORDER BY m.ROWID ASC LIMIT 50", (self.last_rowid,)).fetchall()
        for rowid, text, body, from_me, handle, group, assoc, item_type in rows:
            self.last_rowid = max(self.last_rowid, rowid)
            if from_me or assoc or item_type:  # skip my own, reactions, system events
                continue
            text = (text or decode_attributed_body(body) or "").replace("￼", "").strip()
            if not text:
                text = "(an attachment)"
            self._handle(self._name(handle), handle or "", group or "", text)

    def _handle(self, name: str, handle: str, group: str, text: str) -> None:
        cfg = self.get_config()
        msg = {"from": name, "group": group, "text": text[:600], "at": time.time()}
        busy = self.busy_state()
        if self._priority(name, handle, text):
            # Priority breaks through — but stays silent (on screen only) during calls.
            self.notify({"type": "message_alert", "mode": "now", "priority": True,
                         "speak": not busy["in_call"], "read_text": cfg.get("read_messages_aloud", True), **msg})
        elif busy["busy"]:
            with self._lock:
                self.held.append(msg)
            self.notify({"type": "messages_held", "count": len(self.held), "why": busy["why"]})
        else:
            self.notify({"type": "message_alert", "mode": "now", "priority": False, "speak": True,
                         "read_text": cfg.get("read_messages_aloud", True), **msg})

    def _expire(self, cfg: dict) -> None:
        limit = float(cfg.get("hold_hours", 3)) * 3600
        with self._lock:
            while self.held and time.time() - self.held[0]["at"] > limit:
                self.held.popleft()

    def _maybe_release(self) -> None:
        busy = self.busy_state()["busy"]
        if self._was_busy and not busy and self.held:
            items = self.take_held()
            self.notify({"type": "messages_release", "messages": items,
                         "read_text": self.get_config().get("read_messages_aloud", True)})
        self._was_busy = busy

    def take_held(self) -> list[dict]:
        """Hand over held messages and forget them."""
        with self._lock:
            items = list(self.held)
            self.held.clear()
        return [{k: v for k, v in m.items() if k != "at"} for m in items]

    def held_count(self) -> int:
        return len(self.held)
