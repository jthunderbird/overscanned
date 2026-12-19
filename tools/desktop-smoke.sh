#!/usr/bin/env bash
# Smoke test of a desktop build (tools/build-desktop.mjs): start it without a browser, check the
# server answers with uploads on, serves the core and the page, then stop it.
#   tools/desktop-smoke.sh <program>
set -uo pipefail
bin="$1"
port="${PORT:-35080}"
OVERSCANNED_NO_BROWSER=1 "$bin" > desktop-smoke.log 2>&1 &
pid=$!
ok=
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$port/api/info" 2>/dev/null | grep -q '"upload":true'; then ok=1; break; fi
  sleep 1
done
[ -n "$ok" ] && curl -fsS "http://127.0.0.1:$port/core/version.txt" >/dev/null || ok=
[ -n "$ok" ] && curl -fsS "http://127.0.0.1:$port/" | grep -q wordmark || ok=
cat desktop-smoke.log
kill "$pid" 2>/dev/null
taskkill //F //IM "$(basename "$bin")" >/dev/null 2>&1 || true
if [ -n "$ok" ]; then echo "desktop smoke test ok"; else echo "desktop smoke test FAILED" >&2; exit 1; fi
