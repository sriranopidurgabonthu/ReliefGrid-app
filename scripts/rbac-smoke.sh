#!/usr/bin/env bash
# Phase 2 smoke test: read filtering and role scope. Starts the API on port 8012, then stops it.
set -u

PY=.venv/Scripts/python.exe
[ -x "$PY" ] || PY=python
COOKIE=.tmp-rbac-cookies.txt
BODY=.tmp-rbac-body.json
LOG=.tmp-rbac-api.log
BASE=http://127.0.0.1:8012
rm -f "$COOKIE" "$BODY" "$LOG"

"$PY" -m uvicorn backend.main:app --host 127.0.0.1 --port 8012 >"$LOG" 2>&1 &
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
counts() { "$PY" -c 'import json,sys;d=json.load(sys.stdin);print("camps=%d suppliers=%d vehicles=%d orders=%d" % (len(d["camps"]),len(d["suppliers"]),len(d["vehicles"]),len(d["orders"])))' <"$BODY"; }
login() { rm -f "$COOKIE"; req -c "$COOKIE" -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' -d "{\"email\":\"$1\",\"password\":\"relief123\"}" >/dev/null; }

echo "== anonymous =="
for path in state camps suppliers vehicles orders metrics weather audit agents/feed; do
  echo -n "GET /api/$path -> "; req "$BASE/api/$path"; echo " (want 401)"
done

echo "== coordinator =="
login coordinator@reliefgrid.local
echo -n "GET /api/state -> "; req -b "$COOKIE" "$BASE/api/state"; echo; counts | sed 's/^/  /'
echo -n "GET /api/audit rows -> "; req -b "$COOKIE" "$BASE/api/audit" >/dev/null; "$PY" -c 'import json;print(len(json.load(open(".tmp-rbac-body.json"))))'
echo -n "POST /api/simulate/tick -> "; req -b "$COOKIE" -X POST "$BASE/api/simulate/tick"; echo " (want 200)"
echo -n "POST /api/simulate/reset -> "; req -b "$COOKIE" -X POST "$BASE/api/simulate/reset"; echo " (want 200)"

echo "== camp operator (CAMP-01) =="
login camp@reliefgrid.local
echo -n "GET /api/state -> "; req -b "$COOKIE" "$BASE/api/state"; echo; counts | sed 's/^/  /'
echo -n "GET /api/camps ids -> "; req -b "$COOKIE" "$BASE/api/camps" >/dev/null; "$PY" -c 'import json;print([c["id"] for c in json.load(open(".tmp-rbac-body.json"))])'
echo -n "GET /api/orders -> "; req -b "$COOKIE" "$BASE/api/orders"; echo
echo -n "POST /api/simulate/tick -> "; req -b "$COOKIE" -X POST "$BASE/api/simulate/tick"; echo " (want 403)"

echo "== supplier (SUP-01) =="
login supplier@reliefgrid.local
echo -n "GET /api/state -> "; req -b "$COOKIE" "$BASE/api/state"; echo; counts | sed 's/^/  /'
echo -n "GET /api/suppliers ids -> "; req -b "$COOKIE" "$BASE/api/suppliers" >/dev/null; "$PY" -c 'import json;print([s["id"] for s in json.load(open(".tmp-rbac-body.json"))])'

echo "== driver (V-01) =="
login driver@reliefgrid.local
echo -n "GET /api/state -> "; req -b "$COOKIE" "$BASE/api/state"; echo; counts | sed 's/^/  /'
echo -n "GET /api/vehicles ids -> "; req -b "$COOKIE" "$BASE/api/vehicles" >/dev/null; "$PY" -c 'import json;print([v["id"] for v in json.load(open(".tmp-rbac-body.json"))])'
echo -n "GET /api/audit -> "; req -b "$COOKIE" "$BASE/api/audit"; echo; "$PY" -c 'import json;rows=json.load(open(".tmp-rbac-body.json"));print("  own rows only:", all((r["details"].get("by")=="driver@reliefgrid.local" or r["details"].get("email")=="driver@reliefgrid.local") for r in rows), "count:", len(rows))'
echo -n "GET /api/agents/feed -> "; req -b "$COOKIE" "$BASE/api/agents/feed"; echo; "$PY" -c 'import json;print("  feed items:", len(json.load(open(".tmp-rbac-body.json"))))'
echo -n "GET /api/metrics -> "; req -b "$COOKIE" "$BASE/api/metrics"; echo " (want 200)"
echo -n "GET /api/weather -> "; req -b "$COOKIE" "$BASE/api/weather"; echo " (want 200)"
echo -n "POST /api/orders/RG-XXXX/approve -> "; req -b "$COOKIE" -X POST "$BASE/api/orders/RG-XXXX/approve" -H 'Content-Type: application/json' -d '{"note":"probe"}'; echo " (want 403)"
echo -n "admin-only POST /api/auth/users -> "; req -b "$COOKIE" -X POST "$BASE/api/auth/users" -H 'Content-Type: application/json' -d '{"email":"probe@reliefgrid.local","name":"Probe Desk","password":"relief123","role":"driver"}'; echo " (want 403)"

echo "== SSE stream =="
login coordinator@reliefgrid.local
echo -n "GET /api/agents/stream -> "; curl -s -m 2 -o .tmp-rbac-sse.txt -w '%{http_code}' -b "$COOKIE" "$BASE/api/agents/stream"; echo " (want 200)"
head -c 60 .tmp-rbac-sse.txt; echo
rm -f "$COOKIE" "$BODY" .tmp-rbac-sse.txt

echo "API log tail:"; tail -3 "$LOG"
rm -f "$LOG"
