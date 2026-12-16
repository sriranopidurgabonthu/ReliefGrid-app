#!/usr/bin/env bash
# Smoke test for the auth endpoints. Starts the API on port 8011, then stops it.
set -u

PY=.venv/Scripts/python.exe
[ -x "$PY" ] || PY=python
COOKIE=/tmp/rg-cookies.txt
BODY=/tmp/rg-body.json
LOG=/tmp/rg-api.log
rm -f "$COOKIE"

"$PY" -m uvicorn backend.main:app --host 127.0.0.1 --port 8011 >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null' EXIT

code=""
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8011/api/health)
  [ "$code" = "200" ] && break
  sleep 0.5
done
if [ "$code" != "200" ]; then echo "API did not start"; cat "$LOG"; exit 1; fi
echo "health -> $code"

req() { curl -s -o "$BODY" -w '%{http_code}' "$@"; }

echo -n "anonymous POST /api/requests -> "
req -X POST http://127.0.0.1:8011/api/requests -H 'Content-Type: application/json' -d '{"camp_id":"CAMP-01","item":"Water","quantity":5}'
echo " (want 401)"

echo -n "wrong password -> "
req -X POST http://127.0.0.1:8011/api/auth/login -H 'Content-Type: application/json' -d '{"email":"coordinator@reliefgrid.local","password":"wrong"}'
echo " (want 401)"

echo -n "login coordinator -> "
req -c "$COOKIE" -X POST http://127.0.0.1:8011/api/auth/login -H 'Content-Type: application/json' -d '{"email":"coordinator@reliefgrid.local","password":"relief123"}'
echo " (want 200)"
grep -i 'rg_session' "$COOKIE" | sed 's/\(rg_session[[:space:]][^[:space:]]\{8\}\).*/\1…/' | head -1

echo -n "GET /api/auth/me -> "
req -b "$COOKIE" http://127.0.0.1:8011/api/auth/me
echo " (want 200)"
cat "$BODY"; echo

echo -n "coordinator POST /api/requests -> "
req -b "$COOKIE" -X POST http://127.0.0.1:8011/api/requests -H 'Content-Type: application/json' -d '{"camp_id":"CAMP-01","item":"Water","quantity":5}'
echo " (want 200)"
ORDER=$(cat "$BODY" | sed -n 's/.*"id": "\(RG-[A-Z0-9]*\)".*/\1/p')
echo "order: $ORDER"

echo -n "coordinator POST /api/simulate/reset -> "
req -b "$COOKIE" -X POST http://127.0.0.1:8011/api/simulate/reset
echo " (want 200)"

echo -n "coordinator creates a user -> "
req -b "$COOKIE" -X POST http://127.0.0.1:8011/api/auth/users -H 'Content-Type: application/json' -d '{"email":"new.camp@reliefgrid.local","name":"New Camp Desk","password":"relief123","role":"camp_operator","org_id":"CAMP-03"}'
echo " (want 403, admin only)"

rm -f "$COOKIE" "$BODY"

echo -n "driver login -> "
req -c "$COOKIE" -X POST http://127.0.0.1:8011/api/auth/login -H 'Content-Type: application/json' -d '{"email":"driver@reliefgrid.local","password":"relief123"}'
echo " (want 200)"

echo -n "driver POST /api/simulate/reset -> "
req -b "$COOKIE" -X POST http://127.0.0.1:8011/api/simulate/reset
echo " (want 403)"

echo -n "driver POST /api/requests -> "
req -b "$COOKIE" -X POST http://127.0.0.1:8011/api/requests -H 'Content-Type: application/json' -d '{"camp_id":"CAMP-01","item":"Water","quantity":5}'
echo " (want 403)"

rm -f "$COOKIE"
echo -n "camp operator login -> "
req -c "$COOKIE" -X POST http://127.0.0.1:8011/api/auth/login -H 'Content-Type: application/json' -d '{"email":"camp@reliefgrid.local","password":"relief123"}'
echo " (want 200)"

echo -n "camp operator request for own camp -> "
req -b "$COOKIE" -X POST http://127.0.0.1:8011/api/requests -H 'Content-Type: application/json' -d '{"camp_id":"CAMP-01","item":"Food","quantity":10}'
echo " (want 200)"

echo -n "camp operator request for CAMP-02 -> "
req -b "$COOKIE" -X POST http://127.0.0.1:8011/api/requests -H 'Content-Type: application/json' -d '{"camp_id":"CAMP-02","item":"Food","quantity":10}'
echo " (want 403)"
cat "$BODY"; echo

echo -n "logout -> "
req -b "$COOKIE" -c "$COOKIE" -X POST http://127.0.0.1:8011/api/auth/logout
echo " (want 200)"

echo -n "GET /api/auth/me after logout -> "
req -b "$COOKIE" http://127.0.0.1:8011/api/auth/me
echo " (want 401)"
cat "$BODY"; echo

echo "API log tail:"; tail -3 "$LOG"
