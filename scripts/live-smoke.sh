#!/usr/bin/env bash
# Checks the live-data wiring: status endpoint, and that a bad key falls back cleanly.
set -u

PY=.venv/Scripts/python.exe
[ -x "$PY" ] || PY=python
COOKIE=.tmp-live-cookies.txt
BODY=.tmp-live-body.json
LOG=.tmp-live-api.log
BASE=http://127.0.0.1:8013
rm -f "$COOKIE" "$BODY" "$LOG"

OPENWEATHER_API_KEY=not-a-real-key MAPBOX_ACCESS_TOKEN=not-a-real-token \
  "$PY" -m uvicorn backend.main:app --host 127.0.0.1 --port 8013 >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null' EXIT

code=""
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/health")
  [ "$code" = "200" ] && break
  sleep 0.5
done
if [ "$code" != "200" ]; then echo "API did not start"; cat "$LOG"; exit 1; fi

req() { curl -s -o "$BODY" -w '%{http_code}' "$@"; }

echo -n "login -> "
req -c "$COOKIE" -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' -d '{"email":"coordinator@reliefgrid.local","password":"relief123"}'
echo " (want 200)"

echo -n "GET /api/integrations -> "
req -b "$COOKIE" "$BASE/api/integrations"; echo " (want 200)"
cat "$BODY"; echo
grep -q '"key":true' "$BODY" && echo "  keys reported as configured: yes" || echo "  keys reported as configured: NO"

echo -n "GET /api/weather with a bad key -> "
req -b "$COOKIE" "$BASE/api/weather"; echo " (want 200, fallback source)"
cat "$BODY"; echo
echo -n "GET /api/integrations after the bad key -> "
req -b "$COOKIE" "$BASE/api/integrations"; echo " (want 200, weather ok:false)"
cat "$BODY"; echo
grep -q '"ok":false' "$BODY" && echo "  bad key reported: yes" || echo "  bad key reported: NO"

echo -n "POST /api/requests with a bad routing key -> "
req -b "$COOKIE" -X POST "$BASE/api/requests" -H 'Content-Type: application/json' -d '{"camp_id":"CAMP-01","item":"Water","quantity":5}'
echo " (want 200)"
"$PY" -c 'import json;o=json.load(open(".tmp-live-body.json"));print("  live_route:", o.get("live_route"), "| status:", o.get("status"))'

echo -n "GET /api/state still works -> "
req -b "$COOKIE" "$BASE/api/state"; echo " (want 200)"

rm -f "$COOKIE" "$BODY"
echo -n "API log errors (tracebacks): "; grep -c "Traceback" "$LOG" || true
echo -n "API log key warnings: "; grep -c "OpenWeather call failed" "$LOG" || true
rm -f "$LOG"
