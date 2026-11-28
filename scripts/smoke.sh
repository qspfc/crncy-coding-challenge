#!/usr/bin/env bash
# Happy-path check of your platform. Needs bash and curl only.
#   PLATFORM_BASE_URL   where your internal service listens (default http://localhost:8080)
# Run it with the partners and your platform up. It requests one disbursement to test account
# ...0001 and waits up to 60 seconds for DISBURSED and a DELIVERED notification.
set -u

BASE="${PLATFORM_BASE_URL:-http://localhost:8080}"
BASE="${BASE%/}"
LOAN_ID="smoke-$(date +%s)-$$"
LAST=""

fail() { echo "FAIL: $1"; echo "last response: ${LAST:-none}"; exit 1; }

echo "1. waiting for $BASE/health (up to 60 seconds)"
deadline=$((SECONDS + 60))
until [ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$BASE/health")" = "200" ]; do
  [ "$SECONDS" -ge "$deadline" ] && fail "no 200 from /health"
  sleep 1
done
echo "   healthy"

echo "2. POST /disbursements loan_id=$LOAN_ID"
body=$(cat <<JSON
{"loan_id":"$LOAN_ID","amount_minor":125000,"currency":"BZD",
 "customer":{"name":"Ana Example","phone":"+5016100001"},
 "beneficiary":{"name":"Ana Example","account_number":"4000100001","bank_code":"NBZ"}}
JSON
)
LAST=$(curl -s -m 10 -w ' [HTTP %{http_code}]' -X POST "$BASE/disbursements" \
  -H 'Content-Type: application/json' -d "$body")
echo "   $LAST"
case "$LAST" in
  *"[HTTP 2"[0-9][0-9]"]") ;;
  *) fail "POST /disbursements did not answer 2xx" ;;
esac

echo "3. polling GET /disbursements/$LOAN_ID (up to 60 seconds)"
deadline=$((SECONDS + 60))
while [ "$SECONDS" -lt "$deadline" ]; do
  LAST=$(curl -s -m 5 "$BASE/disbursements/$LOAN_ID")
  compact=$(printf '%s' "$LAST" | tr -d ' \n\r')
  echo "   $LAST"
  notif=$(printf '%s' "$compact" | sed -n -E 's/.*"notification":(\{[^}]*\}).*/\1/p')
  case "$compact" in *'"status":"DISBURSED"'*) disbursed=1 ;; *) disbursed=0 ;; esac
  case "$notif" in *'"status":"DELIVERED"'*) delivered=1 ;; *) delivered=0 ;; esac
  if [ "$disbursed" = 1 ] && [ "$delivered" = 1 ]; then echo "PASS"; exit 0; fi
  sleep 2
done
fail "not DISBURSED with a DELIVERED notification within 60 seconds"
