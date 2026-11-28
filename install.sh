#!/usr/bin/env bash
# A.R.C.H.I.E. one-time installer (macOS / Linux). Also upgrades an old ARCHIE install.
# Creates a "ARCHIE" app you can open from Spotlight, Launchpad or the Dock.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)"
cd "$HOME"   # don't depend on the Terminal's current folder (it may have been deleted)
if [ "$(uname)" = "Darwin" ]; then DEST="$HOME/Library/Application Support/ARCHIE"; else DEST="$HOME/.local/share/archie"; fi
APP_DIR="$DEST/app"; VENV="$DEST/venv"
C='\033[36m'; G='\033[32m'; Y='\033[33m'; R='\033[31m'; N='\033[0m'
say()  { printf "${C}›${N} %s\n" "$*"; }
ok()   { printf "${G}✓${N} %s\n" "$*"; }
warn() { printf "${Y}!${N} %s\n" "$*"; }
die()  { printf "${R}✗ %s${N}\n" "$*"; exit 1; }

printf "\n${C}  A.R.C.H.I.E. installer${N}\n\n"

# 1. Python 3.10+ -------------------------------------------------------------
PY=""
for c in python3.13 python3.12 python3.11 python3.10 \
         /Library/Frameworks/Python.framework/Versions/3.1[0-3]/bin/python3 \
         /opt/homebrew/bin/python3.1[0-3] \
         python3 /opt/homebrew/bin/python3 /usr/local/bin/python3; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3,10) else 1)' 2>/dev/null; then
    PY="$(command -v "$c")"; break
  fi
done
if [ -z "$PY" ]; then
  warn "ARCHIE needs Python 3.10 or newer (the one built into macOS is too old)."
  [ "$(uname)" = "Darwin" ] && open "https://www.python.org/downloads/macos/" || true
  die "Install Python from python.org (the big yellow Download button), then run this installer again."
fi
ok "Python: $("$PY" --version)"

# Apple-chip Macs: always run natively (never under Rosetta/Intel mode)
ARCH=""
if [ "$(uname)" = "Darwin" ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then ARCH="arch -arm64"; fi
PYV="$($ARCH "$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"

# 1b. Upgrade from JARVIS: stop it, keep your data, remove the old app ---------
/usr/bin/curl -s -m 3 -X POST http://127.0.0.1:7777/api/shutdown >/dev/null 2>&1 || true
pkill -f "Application Support/JARVIS/app/server.py" 2>/dev/null || true
pkill -f "Application Support/ARCHIE/app/server.py" 2>/dev/null || true
sleep 1
if [ -d "$HOME/.jarvis" ] && [ ! -d "$HOME/.archie" ]; then
  mv "$HOME/.jarvis" "$HOME/.archie" && ok "Carried over your settings, memories and voice from JARVIS"
  [ -f "$HOME/.archie/jarvis.log" ] && mv "$HOME/.archie/jarvis.log" "$HOME/.archie/archie.log"
fi
OLD_DOCK=0
if [ "$(uname)" = "Darwin" ] && [ -d "$HOME/Applications/JARVIS.app" ]; then
  rm -rf "$HOME/Applications/JARVIS.app" "$HOME/Applications/Stop JARVIS.app" "$HOME/Library/Application Support/JARVIS"
  OLD_DOCK=1
  ok "Removed the old JARVIS app"
fi

# 2. Copy the app --------------------------------------------------------------
say "Installing ARCHIE to: $DEST"
mkdir -p "$APP_DIR"
if [ "$SRC" != "$APP_DIR" ]; then
  # Copy file contents only (no macOS extended attributes, which Downloads may block).
  "$PY" - "$SRC" "$APP_DIR" <<'PYCOPY'
import shutil, sys
src, dst = sys.argv[1], sys.argv[2]
shutil.copytree(src, dst, dirs_exist_ok=True, copy_function=shutil.copyfile,
                ignore=shutil.ignore_patterns(".venv", "__pycache__", "*.pyc"))
PYCOPY
fi
ok "Files copied"

# 3. Dependencies --------------------------------------------------------------
# Rebuild the environment if it was made with a different Python
if [ -x "$VENV/bin/python" ]; then
  OLDV="$($ARCH "$VENV/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || echo none)"
  if [ "$OLDV" != "$PYV" ]; then say "Rebuilding for Python $PYV…"; rm -rf "$VENV"; fi
fi
if [ ! -x "$VENV/bin/python" ]; then $ARCH "$PY" -m venv "$VENV"; fi
say "Installing components (first time takes a minute)…"
$ARCH "$VENV/bin/python" -m pip install -q --upgrade pip
$ARCH "$VENV/bin/python" -m pip install -q --force-reinstall --no-cache-dir -r "$APP_DIR/requirements.txt" >/dev/null
ok "Core installed"
if $ARCH "$VENV/bin/python" -m pip install -q -r "$APP_DIR/requirements-voice.txt" 2>/dev/null; then
  ok "Neural voice engine installed (the voice itself downloads on first launch, ~350 MB)"
else
  warn "The British neural voice needs Python 3.10–3.13 (you have $PYV). ARCHIE will use the Mac voice for now."
  warn "For the neural voice: install Python 3.13 from python.org, then run this installer again."
fi

# 4. Claude Code (uses your Claude plan) -----------------------------------------
export PATH="$HOME/.local/bin:$PATH"
if ! command -v claude >/dev/null 2>&1; then
  say "ARCHIE talks to Claude through Claude Code, which uses your Claude Pro/Max plan."
  read -r -p "  Install Claude Code now? [Y/n] " a </dev/tty || a=""
  if [[ ! "$a" =~ ^[Nn] ]]; then
    curl -fsSL https://claude.ai/install.sh | bash
  else
    warn "Skipped. You can switch ARCHIE to API-key mode in Settings instead."
  fi
fi
if [ -x "$HOME/.local/bin/claude" ]; then
  for rc in "$HOME/.zshrc" "$HOME/.bash_profile"; do
    if [ "$rc" = "$HOME/.zshrc" ] || [ -f "$rc" ]; then
      grep -qs '.local/bin' "$rc" || printf '\n# Claude Code\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$rc"
    fi
  done
fi
if command -v claude >/dev/null 2>&1; then
  ok "Claude Code: $(claude --version 2>/dev/null | head -1)"
  if claude auth status --json 2>/dev/null | "$VENV/bin/python" -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("loggedIn") else 1)'; then
    ok "Signed in to your Claude account"
  else
    say "A browser window will open. Sign in with your Claude account (the one with your plan)."
    claude auth login --claudeai || warn "Sign-in didn't finish. Run 'claude auth login' in Terminal."
  fi
fi

# 5. App launchers -------------------------------------------------------------
LAUNCH="$DEST/launch.sh"; STOP="$DEST/stop.sh"
cat > "$LAUNCH" <<SH
#!/bin/bash
# Starts ARCHIE in the background (or just opens the window if it's already running).
export PATH="\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:\$PATH"
mkdir -p "\$HOME/.archie"
if /usr/bin/curl -s -m 1 http://127.0.0.1:7777/api/usage >/dev/null 2>&1; then
  exec $ARCH "$VENV/bin/python" "$APP_DIR/server.py" --open-only
fi
# Stay in the foreground: macOS ends an app's child processes when the app exits,
# so the ARCHIE app keeps running (invisibly) for as long as ARCHIE is on.
exec $ARCH "$VENV/bin/python" "$APP_DIR/server.py" >> "\$HOME/.archie/archie.log" 2>&1
SH
cat > "$STOP" <<SH
#!/bin/bash
# Shuts ARCHIE down completely.
/usr/bin/curl -s -m 3 -X POST http://127.0.0.1:7777/api/shutdown >/dev/null 2>&1 || true
sleep 1
pkill -f "$APP_DIR/server.py" 2>/dev/null || true
SH
chmod +x "$LAUNCH" "$STOP"

if [ "$(uname)" = "Darwin" ]; then
  mkdir -p "$HOME/Applications"
  ICNS=""
  if command -v iconutil >/dev/null 2>&1 && [ -f "$APP_DIR/icon.png" ]; then
    T="$(mktemp -d)/AppIcon.iconset"; mkdir -p "$T"
    for s in 16 32 128 256 512; do
      sips -z $s $s "$APP_DIR/icon.png" --out "$T/icon_${s}x${s}.png" >/dev/null
      sips -z $((s*2)) $((s*2)) "$APP_DIR/icon.png" --out "$T/icon_${s}x${s}@2x.png" >/dev/null
    done
    ICNS="$(dirname "$T")/AppIcon.icns"; iconutil -c icns -o "$ICNS" "$T" && true
  fi
  make_app() {  # name, script, bundle-id
    local A="$HOME/Applications/$1.app"
    rm -rf "$A"; mkdir -p "$A/Contents/MacOS" "$A/Contents/Resources"
    printf '#!/bin/bash\nexec "%s"\n' "$2" > "$A/Contents/MacOS/run"; chmod +x "$A/Contents/MacOS/run"
    [ -n "$ICNS" ] && [ -f "$ICNS" ] && cp "$ICNS" "$A/Contents/Resources/AppIcon.icns"
    cat > "$A/Contents/Info.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>$1</string>
  <key>CFBundleDisplayName</key><string>$1</string>
  <key>CFBundleIdentifier</key><string>$3</string>
  <key>CFBundleExecutable</key><string>run</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>2.0</string>
  <key>LSUIElement</key><true/>
  <key>LSArchitecturePriority</key><array><string>arm64</string><string>x86_64</string></array>
</dict></plist>
PL
    codesign --force --deep -s - "$A" >/dev/null 2>&1 || true   # stable identity for privacy permissions
    touch "$A"
  }
  make_app "ARCHIE" "$LAUNCH" "local.archie.launch"
  make_app "Stop ARCHIE" "$STOP" "local.archie.stop"
  ok "Created ARCHIE and Stop ARCHIE in your Applications folder"

  # Dock: swap an old JARVIS icon for ARCHIE automatically; otherwise ask.
  DOCK_ADD=0
  if [ "$OLD_DOCK" = "1" ]; then DOCK_ADD=1; else
    if ! defaults read com.apple.dock persistent-apps 2>/dev/null | grep -q "ARCHIE.app"; then
      read -r -p "  Add ARCHIE to your Dock? [Y/n] " a </dev/tty || a="n"
      [[ ! "$a" =~ ^[Nn] ]] && DOCK_ADD=1
    fi
  fi
  if [ "$DOCK_ADD" = "1" ]; then
    T="$(mktemp)"; defaults export com.apple.dock "$T"
    "$PY" - "$T" "$HOME/Applications/ARCHIE.app" <<'PYDOCK'
import plistlib, sys
path, app = sys.argv[1], sys.argv[2]
with open(path, "rb") as f: d = plistlib.load(f)
apps = d.get("persistent-apps", [])
def url(e): return e.get("tile-data", {}).get("file-data", {}).get("_CFURLString", "")
apps = [e for e in apps if "JARVIS.app" not in url(e) and "ARCHIE.app" not in url(e)]
apps.append({"tile-data": {"file-data": {"_CFURLString": app, "_CFURLStringType": 0}}, "tile-type": "file-tile"})
d["persistent-apps"] = apps
with open(path, "wb") as f: plistlib.dump(d, f)
PYDOCK
    defaults import com.apple.dock "$T" && killall Dock || true
    rm -f "$T"
    ok "ARCHIE is in your Dock"
  fi
  printf "\n${G}  All done.${N} Open ${C}ARCHIE${N} anytime from Spotlight (⌘ Space → \"ARCHIE\"), Launchpad or the Dock.\n"
  printf "  New in A.R.C.H.I.E.: text-message alerts, screen insight, Gmail + planner, news & briefings.\n"
  printf "  Turn them on in Settings (gear icon) → Connections.\n"
  printf "  To shut it down: the red power button in ARCHIE, say \"Archie, shut down\", close its window, or open \"Stop ARCHIE\".\n\n"
  open "$HOME/Applications/ARCHIE.app"
else
  mkdir -p "$HOME/.local/share/applications"
  cat > "$HOME/.local/share/applications/archie.desktop" <<DT
[Desktop Entry]
Name=ARCHIE
Exec=$LAUNCH
Icon=$APP_DIR/icon.png
Type=Application
Categories=Utility;
DT
  ok "Added ARCHIE to your applications menu"
  nohup "$LAUNCH" >/dev/null 2>&1 &
fi
