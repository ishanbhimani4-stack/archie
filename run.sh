#!/usr/bin/env bash
# J.A.R.V.I.S. launcher (macOS / Linux)
set -e
cd "$(dirname "$0")"
PY=${PYTHON:-python3}
if [ ! -d .venv ]; then
  echo "› First run: creating virtual environment…"
  "$PY" -m venv .venv
  ./.venv/bin/pip install -q --upgrade pip
  ./.venv/bin/pip install -q -r requirements.txt
fi
exec ./.venv/bin/python server.py "$@"
