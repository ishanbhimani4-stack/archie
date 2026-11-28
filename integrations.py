"""Outside-world connections for A.R.C.H.I.: news, weather, Google (Gmail +
study planner via a private Apps Script bridge), screen capture, and macOS
"am I busy?" signals. Nothing fetched here is written to disk.
"""
from __future__ import annotations

import base64
import datetime as dt
import email.utils
import json
import os
import platform
import re
import subprocess
import tempfile
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

IS_MAC = platform.system() == "Darwin"
UA = {"User-Agent": "Mozilla/5.0 (Macintosh) ARCHI-assistant/3.0"}


def _get(url: str, timeout: float = 15) -> bytes:
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        return r.read()


# --------------------------------------------------------------------------- #
# News (Google News + BBC RSS — free, live, no key)
# --------------------------------------------------------------------------- #
def _parse_rss(xml_bytes: bytes, default_source: str) -> list[dict]:
    items = []
    root = ET.fromstring(xml_bytes)
    for it in root.iter("item"):
        title = (it.findtext("title") or "").strip()
        src_el = it.find("source")
        source = (src_el.text if src_el is not None and src_el.text else default_source).strip()
        # Google News titles end with " - Source"
        if source and title.endswith(" - " + source):
            title = title[: -len(" - " + source)]
        pub = it.findtext("pubDate") or ""
        try:
            when = email.utils.parsedate_to_datetime(pub).astimezone()
        except Exception:  # noqa: BLE001
            when = None
        items.append({"title": title, "source": source, "link": (it.findtext("link") or "").strip(),
                      "published": when.isoformat() if when else "",
                      "_ts": when.timestamp() if when else 0})
    return items


def news(topic: str | None = None, limit: int = 8, region: str = "US") -> list[dict]:
    region = (region or "US").upper()
    lang = "en-GB" if region == "GB" else "en-US"
    feeds = []
    if topic:
        q = urllib.parse.quote(topic)
        feeds.append((f"https://news.google.com/rss/search?q={q}&hl={lang}&gl={region}&ceid={region}:en", "Google News"))
    else:
        feeds.append((f"https://news.google.com/rss?hl={lang}&gl={region}&ceid={region}:en", "Google News"))
        feeds.append(("https://feeds.bbci.co.uk/news/world/rss.xml", "BBC News"))
    items, errors = [], []
    for url, name in feeds:
        try:
            items += _parse_rss(_get(url), name)
        except Exception as e:  # noqa: BLE001
            errors.append(f"{name}: {e}")
    if not items and errors:
        raise RuntimeError("; ".join(errors))
    seen, out = set(), []
    for it in sorted(items, key=lambda x: x["_ts"], reverse=True):
        key = re.sub(r"\W+", "", it["title"].lower())[:60]
        if key in seen:
            continue
        seen.add(key)
        it.pop("_ts", None)
        out.append(it)
        if len(out) >= limit:
            break
    return out


# --------------------------------------------------------------------------- #
# Weather (Open-Meteo — free, no key)
# --------------------------------------------------------------------------- #
WMO = {0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "foggy", 48: "foggy",
       51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 61: "light rain", 63: "rain",
       65: "heavy rain", 66: "freezing rain", 67: "freezing rain", 71: "light snow", 73: "snow",
       75: "heavy snow", 77: "snow grains", 80: "rain showers", 81: "rain showers",
       82: "violent rain showers", 85: "snow showers", 86: "snow showers", 95: "thunderstorms",
       96: "thunderstorms with hail", 99: "thunderstorms with hail"}


def geocode(city: str) -> dict:
    d = json.loads(_get("https://geocoding-api.open-meteo.com/v1/search?count=1&name=" + urllib.parse.quote(city)))
    if not d.get("results"):
        raise RuntimeError(f"couldn't find a place called {city!r}")
    r = d["results"][0]
    return {"name": r["name"], "region": r.get("admin1", ""), "country": r.get("country_code", ""),
            "lat": r["latitude"], "lon": r["longitude"]}


def weather(city: str, units: str = "fahrenheit") -> dict:
    place = geocode(city)
    unit = "fahrenheit" if units.startswith("f") else "celsius"
    url = ("https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}"
           "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m"
           "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code,sunrise,sunset"
           "&timezone=auto&forecast_days=1&temperature_unit={u}&wind_speed_unit=mph").format(
        lat=place["lat"], lon=place["lon"], u=unit)
    d = json.loads(_get(url))
    cur, day = d["current"], d["daily"]
    sym = "°F" if unit == "fahrenheit" else "°C"
    return {"place": f"{place['name']}, {place['region'] or place['country']}",
            "now": f"{round(cur['temperature_2m'])}{sym}, {WMO.get(cur['weather_code'], 'unknown')}",
            "feels_like": f"{round(cur['apparent_temperature'])}{sym}",
            "high": f"{round(day['temperature_2m_max'][0])}{sym}", "low": f"{round(day['temperature_2m_min'][0])}{sym}",
            "rain_chance": f"{day['precipitation_probability_max'][0]}%",
            "today": WMO.get(day["weather_code"][0], ""),
            "sunrise": day["sunrise"][0][-5:], "sunset": day["sunset"][0][-5:]}


# --------------------------------------------------------------------------- #
# Google bridge (your own Apps Script web app: Gmail + Sheets + Docs, read-only)
# --------------------------------------------------------------------------- #
def google(bridge_url: str, token: str, action: str, **params) -> dict:
    if not bridge_url:
        raise RuntimeError("Google isn't connected yet. Set it up in Settings → Connections.")
    if "/macros/library/" in bridge_url:
        raise RuntimeError("that's a Library link. In Apps Script choose Deploy → New deployment → gear → "
                           "Web app (not Library), then copy the Web app URL ending in /exec")
    if "/macros/s/" not in bridge_url or not bridge_url.rstrip("/").endswith(("/exec", "/dev")):
        raise RuntimeError("that doesn't look like a Web app URL. It should look like "
                           "https://script.google.com/macros/s/…/exec")
    q = urllib.parse.urlencode({"token": token, "action": action, **{k: v for k, v in params.items() if v}})
    raw = _get(bridge_url + ("&" if "?" in bridge_url else "?") + q, timeout=40)
    try:
        d = json.loads(raw)
    except json.JSONDecodeError:
        raise RuntimeError("Google sent back a web page instead of data. Make sure the deployment is a Web app with "
                           "'Execute as: Me' and 'Who has access: Anyone', and that you authorized it") from None
    if isinstance(d, dict) and d.get("error"):
        raise RuntimeError(d["error"])
    return d


def google_doc_id(link: str) -> tuple[str, str] | None:
    """Return (kind, id) for a Google Sheets/Docs link, or None."""
    m = re.search(r"docs\.google\.com/(spreadsheets|document)/d/([A-Za-z0-9_-]{20,})", link or "")
    if not m:
        return None
    return ("sheet" if m.group(1) == "spreadsheets" else "doc"), m.group(2)


PEOPLE_QUERY = " -category:promotions -category:social -category:updates -category:forums -from:(noreply OR no-reply OR donotreply OR do-not-reply)"
_BOT_LOCAL = re.compile(r"(no-?reply|do-?not-?reply|notification|notify|newsletter|news|digest|updates?|alerts?|mailer|"
                        r"marketing|promo|offers?|deals|support|help|info|hello|team|billing|receipts?|invoice|orders?|"
                        r"account|security|verify|admin|system|automated|bounce|postmaster|feedback|survey|store|shop)", re.I)
_BOT_DOMAIN = re.compile(r"(mailchimp|sendgrid|amazonses|mailgun|substack|medium\.com|linkedin|facebookmail|instagram|"
                         r"youtube|twitter|x\.com|tiktok|reddit|discord|quora|pinterest|spotify|netflix|amazon|ebay|"
                         r"classroom\.google|accounts\.google|google\.com|apple\.com|microsoft|canva|notion|github|"
                         r"duolingo|khanacademy|collegeboard|naviance|schoology|canvas|instructure|remind\.com)", re.I)


def is_from_person(sender: str) -> bool:
    """Heuristic: True if an email looks like it came from an actual person, not an automated sender."""
    m = re.search(r"<([^>]+)>", sender or "")
    addr = (m.group(1) if m else sender or "").strip().lower()
    local, _, domain = addr.partition("@")
    if not local or _BOT_LOCAL.search(local) or _BOT_DOMAIN.search(domain):
        return False
    return True


def gmail(bridge_url, token, query="is:unread in:inbox newer_than:3d", limit=8, people_only=True) -> list[dict]:
    q = query + (PEOPLE_QUERY if people_only else "")
    msgs = google(bridge_url, token, "gmail", q=q, max=str(min(20, limit * 2 if people_only else limit))).get("messages", [])
    if people_only:
        msgs = [m for m in msgs if is_from_person(m.get("from", ""))]
    return msgs[:limit]


_MONTHS = {m: i for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}


def _row_date(row: list) -> dt.date | None:
    """Find a date in a spreadsheet row (9/25, 9/25/2025, 2025-09-25, Sep 25, Thursday September 25)."""
    today = dt.date.today()
    for cell in row:
        c = str(cell).strip().lower()
        if not c:
            continue
        m = re.search(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b", c)
        if m:
            y, mo, d = map(int, m.groups())
        else:
            m = re.search(r"\b(\d{1,2})/(\d{1,2})(?:/(\d{2,4}))?\b", c)
            if m:
                mo, d = int(m.group(1)), int(m.group(2))
                y = int(m.group(3)) if m.group(3) else None
            else:
                m = re.search(r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?", c)
                if not m:
                    continue
                mo, d = _MONTHS[m.group(1)], int(m.group(2))
                y = int(m.group(3)) if m.group(3) else None
        if y is not None and y < 100:
            y += 2000
        if y is None:  # no year: pick the occurrence closest to today (school-year friendly)
            cands = []
            for yy in (today.year - 1, today.year, today.year + 1):
                try:
                    cands.append(dt.date(yy, mo, d))
                except ValueError:
                    pass
            if not cands:
                continue
            return min(cands, key=lambda x: abs((x - today).days))
        try:
            return dt.date(y, mo, d)
        except ValueError:
            continue
    return None


def _focus_rows(rows: list[list], keep_past_days: int = 7, max_rows: int = 120) -> tuple[list[list], str]:
    """Keep the header plus rows dated from about a week ago onward; fall back to the most recent rows."""
    if not rows:
        return rows, ""
    header, body = rows[0], rows[1:]
    today = dt.date.today()
    dated = [(r, _row_date(r)) for r in body]
    n_dated = sum(1 for _, dd in dated if dd)
    if n_dated >= 3:
        keep = [r for r, dd in dated if dd and dd >= today - dt.timedelta(days=keep_past_days)]
        keep.sort(key=_row_date)
        note = f"(showing {len(keep[:max_rows])} rows dated from {(today - dt.timedelta(days=keep_past_days)).isoformat()} onward, out of {len(body)})"
        return [header] + keep[:max_rows], note
    return [header] + body[-max_rows:], f"(showing the last {min(len(body), max_rows)} of {len(body)} rows)"


def planner(bridge_url, token, links: list[str], max_chars: int = 12000) -> list[dict]:
    out = []
    for link in links:
        ref = google_doc_id(link.strip())
        if not ref:
            continue
        kind, gid = ref
        try:
            d = google(bridge_url, token, kind, id=gid)
            if kind == "sheet":
                text = []
                for sh in d.get("sheets", []):
                    rows = [r for r in sh.get("rows", []) if any(str(c).strip() for c in r)]
                    rows, note = _focus_rows(rows)
                    text.append(f"## {sh.get('name')} {note}\n" + "\n".join(" | ".join(str(c) for c in r) for r in rows))
                body = "\n\n".join(text)
            else:
                body = d.get("text", "")
            out.append({"title": d.get("title", "Planner"), "content": body[:max_chars]})
        except Exception as e:  # noqa: BLE001
            out.append({"title": link, "error": str(e)})
    return out


# --------------------------------------------------------------------------- #
# Screen
# --------------------------------------------------------------------------- #
def screenshot(max_side: int = 1568) -> dict:
    """Capture the main display. The image is held in memory only; the temp file is deleted at once."""
    if not IS_MAC:
        raise RuntimeError("screen capture is only available on macOS")
    fd, path = tempfile.mkstemp(suffix=".jpg")
    os.close(fd)
    try:
        r = subprocess.run(["screencapture", "-x", "-m", "-t", "jpg", path], capture_output=True, timeout=15)
        if r.returncode != 0 or os.path.getsize(path) == 0:
            raise RuntimeError("macOS blocked the screenshot. Give ARCHI Screen Recording permission in Settings → Connections.")
        subprocess.run(["sips", "-Z", str(max_side), "-s", "formatOptions", "70", path],
                       capture_output=True, timeout=15)
        data = Path(path).read_bytes()
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    return {"image_b64": base64.b64encode(data).decode(), "media_type": "image/jpeg"}


def screen_permission() -> str:
    if not IS_MAC:
        return "unsupported"
    try:
        s = screenshot(max_side=64)
        # Without permission macOS returns only the desktop wallpaper; we can't tell for sure,
        # but a failed capture definitely means no permission.
        return "ok" if s["image_b64"] else "denied"
    except Exception:  # noqa: BLE001
        return "denied"


PRIVACY_PANES = {
    "full_disk": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    "screen": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
}


def open_privacy_pane(kind: str) -> None:
    if IS_MAC and kind in PRIVACY_PANES:
        subprocess.Popen(["open", PRIVACY_PANES[kind]])


# --------------------------------------------------------------------------- #
# "Is Ishan busy?" signals (macOS)
# --------------------------------------------------------------------------- #
def frontmost_app() -> str:
    if not IS_MAC:
        return ""
    try:
        asn = subprocess.run(["lsappinfo", "front"], capture_output=True, text=True, timeout=3).stdout.strip()
        info = subprocess.run(["lsappinfo", "info", "-only", "name", asn], capture_output=True, text=True,
                              timeout=3).stdout
        m = re.search(r'"(?:LSDisplayName|name)"\s*=\s*"([^"]+)"', info)
        return m.group(1) if m else ""
    except Exception:  # noqa: BLE001
        return ""


def macos_focus_on() -> bool:
    """True when a macOS Focus / Do Not Disturb is active (needs Full Disk Access)."""
    p = Path.home() / "Library/DoNotDisturb/DB/Assertions.json"
    try:
        d = json.loads(p.read_text())
        for entry in d.get("data", []):
            if entry.get("storeAssertionRecords"):
                return True
    except Exception:  # noqa: BLE001
        pass
    return False


def now_local() -> dt.datetime:
    return dt.datetime.now().astimezone()


# --------------------------------------------------------------------------- #
# Startup & desktop (macOS)
# --------------------------------------------------------------------------- #
LOGIN_PLIST = Path.home() / "Library/LaunchAgents/local.archie.login.plist"
APP_BUNDLE = Path.home() / "Applications/ARCHI.app"


def set_open_at_login(enabled: bool) -> str:
    """Start ARCHI when Ishan logs in (a per-user LaunchAgent that opens the ARCHI app)."""
    if not IS_MAC:
        return "unsupported"
    if not enabled:
        LOGIN_PLIST.unlink(missing_ok=True)
        return "off"
    LOGIN_PLIST.parent.mkdir(parents=True, exist_ok=True)
    LOGIN_PLIST.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.archie.login</string>
  <key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-a</string><string>{APP_BUNDLE}</string></array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict></plist>
""")
    return "on"


def open_at_login_enabled() -> bool:
    return LOGIN_PLIST.exists()


def set_wallpaper(image: Path) -> None:
    """Set the desktop picture on every display (macOS asks once to allow controlling System Events)."""
    if not IS_MAC:
        raise RuntimeError("wallpaper can only be set on macOS")
    script = f'tell application "System Events" to tell every desktop to set picture to POSIX file "{image}"'
    r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or "macOS refused. Allow ARCHI to control System Events when asked.")


# --------------------------------------------------------------------------- #
# Sidebar mode: Chrome on the left, Archi docked as a sidebar on the right
# --------------------------------------------------------------------------- #
SIDEBAR_W = 400


def _osa(script: str) -> str:
    r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or "macOS refused. Allow ARCHI to control Google Chrome when asked.")
    return r.stdout.strip()


_BROWSE_WIN = {"id": 0}  # Archi's own Chrome browsing window, reused across requests

_SIDEBAR_SCRIPT = """
on run argv
  set theURL to item 1 of argv
  set bwId to (item 2 of argv) as integer
  set W to (item 3 of argv) as integer
  tell application "Finder" to set {sx, sy, sw, sh} to bounds of window of desktop
  -- 1. Leave macOS full screen, so Archi and Chrome share ONE desktop (no black half, no separate Space)
  try
    tell application "System Events" to tell process "Google Chrome"
      repeat with x in windows
        if name of x contains "A.R.C.H.I." and (value of attribute "AXFullScreen" of x) is true then
          set value of attribute "AXFullScreen" of x to false
          delay 1.3
        end if
      end repeat
    end tell
  end try
  tell application "Google Chrome"
    set aw to missing value
    repeat with w in windows
      if title of active tab of w contains "A.R.C.H.I." then set aw to contents of w
    end repeat
    if aw is not missing value then
      set ab to bounds of aw
      if (item 2 of ab) is 0 and (item 4 of ab) is sh then return "FULLSCREEN"
    end if
    -- 2. Archi's own browsing window (created on this desktop, reused afterwards)
    set bw to missing value
    if bwId > 0 then
      try
        set bw to window id bwId
      end try
    end if
    if bw is missing value then
      set bw to make new window
      if theURL is not "" then set URL of active tab of bw to theURL
    else if theURL is not "" then
      tell bw to make new tab with properties {URL:theURL}
    end if
    -- 3. Tile: page on the left, Archi docked on the right
    set bounds of bw to {sx, sy + 25, sw - W, sh}
    if aw is not missing value then set bounds of aw to {sw - W, sy + 25, sw, sh}
    set index of bw to 1
    activate
    return (id of bw) as text
  end tell
end run
"""


def chrome_sidebar(url: str | None = None) -> str:
    """Open `url` in Archi's Chrome window on the left and dock Archi on the right, on the same desktop."""
    if not IS_MAC:
        raise RuntimeError("sidebar mode is only available on macOS")
    r = subprocess.run(["osascript", "-e", _SIDEBAR_SCRIPT, url or "", str(_BROWSE_WIN["id"]), str(SIDEBAR_W)],
                       capture_output=True, text=True, timeout=40)
    out = r.stdout.strip()
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or "macOS refused. Allow ARCHI to control Google Chrome when asked.")
    if out == "FULLSCREEN":
        raise RuntimeError("Archi is in full screen, so he can't sit beside Chrome. Press the green button "
                           "(or Ctrl+Cmd+F) to leave full screen, or give ARCHI Accessibility permission so he can do it himself")
    if out.isdigit():
        _BROWSE_WIN["id"] = int(out)
    return "ok"


def screen_bounds() -> tuple[int, int, int, int] | None:
    if not IS_MAC:
        return None
    try:
        out = _osa('tell application "Finder" to get bounds of window of desktop')
        x, y, w, h = (int(v.strip()) for v in out.split(","))
        return x, y, w, h
    except Exception:  # noqa: BLE001
        return None


def chrome_expand() -> str:
    """Return Archi's window to full size."""
    if not IS_MAC:
        raise RuntimeError("only available on macOS")
    return _osa("""
tell application "Finder" to set {sx, sy, sw, sh} to bounds of window of desktop
tell application "Google Chrome"
  repeat with w in windows
    if title of active tab of w contains "A.R.C.H.I." then
      set bounds of w to {(sw - 1440) div 2, sy + 40, (sw + 1440) div 2, sy + 940}
      set index of w to 1
    end if
  end repeat
end tell
return "ok"
""")


def can_embed(url: str) -> bool:
    """True if the site allows being shown inside Archi's screen panel (no X-Frame-Options / frame-ancestors block)."""
    try:
        req = urllib.request.Request(url, headers=UA, method="GET")
        with urllib.request.urlopen(req, timeout=8) as r:
            xfo = (r.headers.get("X-Frame-Options") or "").lower()
            csp = (r.headers.get("Content-Security-Policy") or "").lower()
    except Exception:  # noqa: BLE001
        return False
    if "deny" in xfo or "sameorigin" in xfo:
        return False
    m = re.search(r"frame-ancestors([^;]*)", csp)
    if m and "*" not in m.group(1):
        return False
    return True
