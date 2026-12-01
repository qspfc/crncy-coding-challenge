#!/usr/bin/env bash
# Happy-path check of your platform. Needs bash and curl only.
#   PLATFORM_BASE_URL   where your internal service listens (default http://localhost:8080)
# Run it with the partners and your platform up. It requests one disbursement to test account
# ...0001 and waits up to 120 seconds for DISBURSED and a DELIVERED notification: 60 seconds for
# each of the two partner results (the payout, then the delivery receipt).
set -u

BASE="${PLATFORM_BASE_URL:-http://localhost:8080}"
BASE="${BASE%/}"
LOAN_ID="smoke-$(date +%s)-$$"
LAST=""

fail() { echo "FAIL: $1"; echo "last response: ${LAST:-none}"; exit 1; }

echo "1. waiting for $BASE/health (up to 60 seconds)"
deadline=$((SECONDS + 60))
until code=$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$BASE/health"); LAST="HTTP $code"; [ "$code" = "200" ]; do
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

# Sets TOP_STATUS to the body's top-level "status" and NOTIFICATION_STATUS to the "status" of its
# top-level "notification" object, each empty when absent. Whitespace is ignored. It folds the
# innermost object or array into a @n@ placeholder until none is left, so a key is only read at its
# own level. Brackets inside string values are masked first, so they never count as structure.
read_statuses() {
  local raw="${1//[[:space:]]/}" s="" c i in_str=0 esc=0 top note groups=()
  local re='^(.*)([{[][^][{}]*[]}])(.*)$'
  TOP_STATUS="" NOTIFICATION_STATUS=""
  for ((i = 0; i < ${#raw}; i++)); do
    c="${raw:i:1}"
    if ((in_str)); then
      if ((esc)); then esc=0
      elif [ "$c" = '\' ]; then esc=1
      elif [ "$c" = '"' ]; then in_str=0
      else case "$c" in '{'|'}'|'['|']') c='_' ;; esac
      fi
    elif [ "$c" = '"' ]; then in_str=1
    fi
    s+="$c"
  done
  while [[ $s =~ $re ]]; do
    groups+=("${BASH_REMATCH[2]}")
    s="${BASH_REMATCH[1]}@$((${#groups[@]} - 1))@${BASH_REMATCH[3]}"
  done
  [[ $s =~ ^@([0-9]+)@$ ]] || return 0
  top="${groups[${BASH_REMATCH[1]}]}"
  [[ $top =~ [{,]\"status\":\"([^\"]*)\" ]] && TOP_STATUS="${BASH_REMATCH[1]}"
  [[ $top =~ [{,]\"notification\":@([0-9]+)@ ]] || return 0
  note="${groups[${BASH_REMATCH[1]}]}"
  [[ $note =~ [{,]\"status\":\"([^\"]*)\" ]] && NOTIFICATION_STATUS="${BASH_REMATCH[1]}"
  return 0
}

echo "3. polling GET /disbursements/$LOAN_ID (up to 120 seconds: 60 for each partner result)"
deadline=$((SECONDS + 120))
while [ "$SECONDS" -lt "$deadline" ]; do
  response=$(curl -s -m 5 -w $'\n%{http_code}' "$BASE/disbursements/$LOAN_ID")
  code="${response##*$'\n'}"
  body="${response%$'\n'*}"
  LAST="$body [HTTP $code]"
  echo "   $LAST"
  if [ "$code" = "200" ]; then
    read_statuses "$body"
    if [ "$TOP_STATUS" = "DISBURSED" ] && [ "$NOTIFICATION_STATUS" = "DELIVERED" ]; then
      echo "PASS"; exit 0
    fi
  fi
  sleep 2
done
fail "not DISBURSED with a DELIVERED notification within 120 seconds"
