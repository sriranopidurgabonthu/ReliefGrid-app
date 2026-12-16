#!/usr/bin/env bash
# Checks the approval path end to end as a coordinator on port 8011.
set -u

PY=.venv/Scripts/python.exe
[ -x "$PY" ] || PY=python
COOKIE=/tmp/rg-approve-cookies.txt
BODY=approve-body.json
LOG=/tmp/rg-api2.log
rm -f "$COOKIE"

"$PY" -m uvicorn backend.main:app --host 127.0.0.1 --port 8011 >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null' EXIT
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8011/api/health)
  [ "$code" = "200" ] && break
  sleep 0.5
done

curl -s -c "$COOKIE" -X POST http://127.0.0.1:8011/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"coordinator@reliefgrid.local","password":"relief123"}' > /dev/null

echo -n "create medicine request -> "
curl -s -b "$COOKIE" -o "$BODY" -w '%{http_code}' -X POST http://127.0.0.1:8011/api/requests \
  -H 'Content-Type: application/json' -d '{"camp_id":"CAMP-01","item":"Medicine","quantity":6}'
echo
ORDER=$("$PY" -c "import json;print(json.load(open('approve-body.json'))['id'])")
STATUS=$("$PY" -c "import json;print(json.load(open('approve-body.json'))['status'])")
echo "order $ORDER status $STATUS"

echo -n "approve -> "
curl -s -b "$COOKIE" -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:8011/api/orders/$ORDER/approve" \
  -H 'Content-Type: application/json' -d '{"note":"Smoke test approval"}'
echo
"$PY" -c "import json;d=json.load(open('approve-body.json'));print('after approve:', d['status'], 'requires_approval:', d['requires_approval'])"

echo -n "second approve (should be 409) -> "
curl -s -b "$COOKIE" -o "$BODY" -w '%{http_code}' -X POST "http://127.0.0.1:8011/api/orders/$ORDER/approve" \
  -H 'Content-Type: application/json' -d '{"note":"again"}'
echo

echo -n "audit has the actor -> "
curl -s -b "$COOKIE" http://127.0.0.1:8011/api/audit | grep -o '"by": "coordinator@reliefgrid.local"' | head -1

rm -f "$COOKIE" "$BODY"
