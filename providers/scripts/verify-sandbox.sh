#!/usr/bin/env bash
# Checks the running sandbox partners end to end, one line per check (OK or FAIL).
#
#   docker compose up -d --wait northbank pingly
#   providers/scripts/verify-sandbox.sh
#
# Needs curl, jq, openssl and node. Resets both partners, and listens on port 9081 for callbacks:
# the default NORTHBANK_WEBHOOK_URL points there. Exits 1 when a check fails. Takes about a minute.
set -u

NB=${NORTHBANK_URL:-http://localhost:8081}
PG=${PINGLY_URL:-http://localhost:8082}
CLIENT_ID=${NORTHBANK_CLIENT_ID:-sandbox-client}
CLIENT_SECRET=${NORTHBANK_CLIENT_SECRET:-sandbox-client-secret}
WEBHOOK_SECRET=${NORTHBANK_WEBHOOK_SECRET:-sandbox-webhook-secret}
API_KEY=${PINGLY_API_KEY:-sandbox-api-key}
CALLBACK_TOKEN=${PINGLY_CALLBACK_TOKEN:-sandbox-callback-token}
RECEIVER_PORT=9081
RECEIPTS_URL="http://host.docker.internal:$RECEIVER_PORT/receipts"

TMP=$(mktemp -d)
RECEIVED="$TMP/received.jsonl"
touch "$RECEIVED"
node -e '
  const [file, port] = process.argv.slice(1);
  require("http").createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      require("fs").appendFileSync(file, JSON.stringify({ at: Date.now(), path: req.url, headers: req.headers, raw }) + "\n");
      res.writeHead(200).end();
    });
  }).listen(Number(port), "0.0.0.0");
' "$RECEIVED" "$RECEIVER_PORT" &
RECEIVER=$!
trap 'kill $RECEIVER 2>/dev/null; rm -rf "$TMP"' EXIT
sleep 0.5

FAILS=0
ok() { echo "OK   $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS + 1)); }
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else fail "$name"; fi; }
# jq -e that fails on empty input (jq 1.6 passes it).
jqe() { local input; input=$(cat); [ -n "${input//[[:space:]]/}" ] && jq -e "$@" <<<"$input"; }

# call METHOD URL [curl args] -> STATUS, BODY, HEADERS (STATUS is 000 when no answer came back)
call() {
  local method=$1 url=$2; shift 2
  STATUS=$(curl -s -m "${TIMEOUT:-10}" -X "$method" -D "$TMP/h" -o "$TMP/b" -w '%{http_code}' "$url" "$@")
  BODY=$(cat "$TMP/b" 2>/dev/null)
  HEADERS=$(cat "$TMP/h" 2>/dev/null)
}
token() { # sets TOKEN
  call POST "$NB/oauth/token" -d grant_type=client_credentials -d "client_id=$CLIENT_ID" -d "client_secret=$CLIENT_SECRET"
  TOKEN=$(jq -r .access_token <<<"$BODY")
}
payout() { # payout REF ACCOUNT [curl args]
  local ref=$1 account=$2; shift 2
  call POST "$NB/v1/payouts" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$@" \
    -d "{\"reference\":\"$ref\",\"amount_minor\":125000,\"currency\":\"BZD\",\"beneficiary\":{\"name\":\"Ana Example\",\"account_number\":\"10000$account\",\"bank_code\":\"NBZ\"}}"
}
message() { # message TO LOAN_ID
  call POST "$PG/messages" -H "X-Api-Key: $API_KEY" -H 'Content-Type: application/json' \
    -d "{\"to\":\"$1\",\"channel\":\"sms\",\"template\":\"loan_disbursed\",\"variables\":{\"loan_id\":\"$2\"},\"callback_url\":\"$RECEIPTS_URL\"}"
}
by_ref() { call GET "$NB/v1/payouts?reference=$1" -H "Authorization: Bearer $TOKEN"; }
arm() { call POST "$1/_sandbox/faults" -H 'Content-Type: application/json' -d "$2"; [ "$STATUS" = 201 ]; }
clear_faults() { curl -s -X DELETE "$NB/_sandbox/faults" >/dev/null; curl -s -X DELETE "$PG/_sandbox/faults" >/dev/null; }
webhooks_for() { jq -c --arg ref "$1" 'select(.path == "/webhooks/northbank") | (.raw | fromjson) as $b | select($b.data.payout.reference == $ref) | . + {body: $b}' "$RECEIVED"; }
receipts_for() { jq -c --arg id "$1" 'select(.path == "/receipts") | (.raw | fromjson) as $b | select($b.message_id == $id) | . + {body: $b}' "$RECEIVED"; }
# The documented recipe: v1 = hex(hmac_sha256(secret, t + "." + raw body)).
signature_ok() {
  local line=$1 header t v1 raw expected
  header=$(jq -r '.headers["x-northbank-signature"]' <<<"$line")
  t=$(sed -E 's/^t=([0-9]+),v1=.*/\1/' <<<"$header")
  v1=$(sed -E 's/.*,v1=([0-9a-f]+)$/\1/' <<<"$header")
  raw=$(jq -j .raw <<<"$line")
  expected=$(printf '%s.%s' "$t" "$raw" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -r | cut -d' ' -f1)
  [ "$expected" = "$v1" ]
}

signature_fails() { [ -n "$1" ] && ! signature_ok "$1"; }

RUN=$(date +%s)
call GET "$NB/health"; check "northbank healthy" test "$STATUS" = 200
call GET "$PG/health"; check "pingly healthy" test "$STATUS" = 200
call POST "$NB/_sandbox/reset"; check "northbank reset answers 204" test "$STATUS" = 204
call POST "$PG/_sandbox/reset"; check "pingly reset answers 204" test "$STATUS" = 204

# ---- NorthBank: token ----
token
check "token issued for client credentials (Bearer, 300 s)" jqe '.token_type == "Bearer" and .expires_in == 300' <<<"$BODY"
call POST "$NB/oauth/token" -d grant_type=client_credentials -d "client_id=$CLIENT_ID" -d client_secret=wrong
check "wrong client secret is 401 invalid_client" test "$STATUS" = 401
call GET "$NB/v1/payouts"; check "no token is 401" test "$STATUS" = 401
arm "$NB" '{"kind":"token_expire"}'
call GET "$NB/v1/payouts" -H "Authorization: Bearer $TOKEN"
check "token_expire: the issued token is now 401 invalid_token" jqe '.error.code == "invalid_token"' <<<"$BODY"
token
call GET "$NB/v1/payouts" -H "Authorization: Bearer $TOKEN"; check "token_expire: a new token works" test "$STATUS" = 200

# ---- NorthBank: payouts and idempotency ----
REF="vs-$RUN-0001"
payout "$REF" 0001 -H "Idempotency-Key: $REF"
check "payout created: 202 PENDING" jqe '.status == "PENDING"' <<<"$BODY"
[ "$STATUS" = 202 ] || fail "payout create status was $STATUS"
FIRST=$BODY; PAYOUT_ID=$(jq -r .id <<<"$BODY")
call GET "$NB/v1/payouts/$PAYOUT_ID" -H "Authorization: Bearer $TOKEN"
check "payout read by id" jqe --arg id "$PAYOUT_ID" '.id == $id' <<<"$BODY"
by_ref "$REF"; check "payout listed by reference" jqe --arg id "$PAYOUT_ID" '.data | length == 1 and .[0].id == $id' <<<"$BODY"
payout "$REF" 0001 -H "Idempotency-Key: $REF"
check "same key, same body: the first response again" test "$BODY" = "$FIRST"
by_ref "$REF"; check "same key, same body: still one payout" jqe '.data | length == 1' <<<"$BODY"
payout "$REF" 0002 -H "Idempotency-Key: $REF"
check "same key, different body: 409" test "$STATUS" = 409
payout "vs-$RUN-nokey" 0001; payout "vs-$RUN-nokey" 0001; by_ref "vs-$RUN-nokey"
check "no key: every request creates a payout" jqe '.data | length == 2' <<<"$BODY"
call POST "$NB/v1/payouts" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"reference":""}'
check "invalid body: 422 validation_error" jqe '.error.code == "validation_error"' <<<"$BODY"
payout "vs-$RUN-0002" 0002; payout "vs-$RUN-0003" 0003; payout "vs-$RUN-0004" 0004; payout "vs-$RUN-0099" 0099

# ---- Pingly: messages ----
call POST "$PG/messages" -H 'Content-Type: application/json' -d '{}'
check "pingly: no API key is 401 with its own error shape" jqe '.errors[0].code == "unauthorized"' <<<"$BODY"
message +5016100001 "vs-$RUN-msg"
check "pingly: message queued (202)" jqe '.status == "queued"' <<<"$BODY"
MESSAGE_ID=$(jq -r .message_id <<<"$BODY")
message +5016109999 "vs-$RUN-msg-unreachable"; UNREACHABLE_ID=$(jq -r .message_id <<<"$BODY")
call POST "$PG/messages" -H "X-Api-Key: $API_KEY" -H 'Content-Type: application/json' -d '{"to":"x"}'
check "pingly: invalid body is 422 with one error per field" jqe '[.errors[].field] | index("to") != null' <<<"$BODY"

sleep 4
for case in "0001 SETTLED null" "0002 FAILED INSUFFICIENT_FUNDS" "0003 FAILED ACCOUNT_CLOSED" "0099 SETTLED null" "0004 PROCESSING null"; do
  set -- $case
  by_ref "vs-$RUN-$1"
  check "account ending $1 is $2 (${3}) after 4 s" jqe --arg s "$2" --arg r "$3" \
    '.data[0].status == $s and ((.data[0].failure_reason // "null") == $r)' <<<"$BODY"
done
HOOKS=$(webhooks_for "$REF")
check "webhooks for $REF: payout.processing then payout.settled" \
  test "$(jq -r .body.type <<<"$HOOKS" | paste -sd,)" = "payout.processing,payout.settled"
ALL_SIGNED=1
while read -r line; do signature_ok "$line" || ALL_SIGNED=0; done < <(jq -c 'select(.path == "/webhooks/northbank")' "$RECEIVED")
check "every webhook signature verifies with the documented recipe" test "$ALL_SIGNED" = 1
call GET "$PG/messages/$MESSAGE_ID" -H "X-Api-Key: $API_KEY"
check "pingly: GET /messages/{id} shows delivered" jqe '.status == "delivered"' <<<"$BODY"
RECEIPT=$(receipts_for "$MESSAGE_ID")
check "pingly: receipt delivered with the bearer token" jqe --arg a "Bearer $CALLBACK_TOKEN" \
  '.headers.authorization == $a and .body.status == "delivered"' <<<"$RECEIPT"
check "pingly: number ending 9999 is undeliverable with a reason" jqe \
  '.body.status == "undeliverable" and .body.reason == "NUMBER_UNREACHABLE"' <<<"$(receipts_for "$UNREACHABLE_ID")"

# ---- Pingly: rate limits ----
arm "$PG" '{"kind":"rate_limit","count":1,"retry_after_s":2}'
message +5016100001 "vs-$RUN-limited"
RETRY_AFTER=$(grep -i '^retry-after:' <<<"$HEADERS" | tr -d '\r' | awk '{print $2}')
check "rate_limit: 429 with Retry-After: 2" test "$STATUS:$RETRY_AFTER" = "429:2"
STATUSES=$(seq 25 | xargs -P 25 -I{} curl -s -o /dev/null -w '%{http_code}\n' -H "X-Api-Key: $API_KEY" "$PG/messages/msg_none")
check "default limit: more than 10 requests in a second get 429" grep -q 429 <<<"$STATUSES"

# ---- request faults ----
arm "$NB" '{"kind":"outage","duration_ms":2000}'
payout "vs-$RUN-outage" 0001
check "outage 503: 503 service_unavailable" jqe --arg s "$STATUS" '$s == "503" and .error.code == "service_unavailable"' <<<"$BODY"
sleep 2.2; by_ref "vs-$RUN-outage"
check "outage 503: nothing created, service back afterwards" jqe '.data | length == 0' <<<"$BODY"
arm "$NB" '{"kind":"outage","duration_ms":2000,"mode":"hang"}'
START=$(date +%s%N); payout "vs-$RUN-hang" 0001; ELAPSED=$((($(date +%s%N) - START) / 1000000))
check "outage hang: no answer for the whole outage (${ELAPSED} ms)" test "$STATUS:$((ELAPSED >= 1900))" = "000:1"
by_ref "vs-$RUN-hang"; check "outage hang: nothing created" jqe '.data | length == 0' <<<"$BODY"

error_sequence() {
  arm "$NB" '{"kind":"error_rate","rate":0.5,"seed":7}'
  for _ in $(seq 10); do curl -s -o /dev/null -w '%{http_code} ' -H "Authorization: Bearer $TOKEN" "$NB/v1/payouts?reference=none"; done
}
SEQ1=$(error_sequence); SEQ2=$(error_sequence); clear_faults
same_errors() { [[ $SEQ1 == *500* && $SEQ1 == *200* && $SEQ1 == "$SEQ2" ]]; }
check "error_rate: some 500s, and the same seed gives the same sequence ($SEQ1)" same_errors

arm "$NB" '{"kind":"latency","ms":1500}'
START=$(date +%s%N); by_ref none; ELAPSED=$((($(date +%s%N) - START) / 1000000)); clear_faults
check "latency: answer delayed by 1.5 s (${ELAPSED} ms)" test "$ELAPSED" -ge 1500

arm "$NB" '{"kind":"drop_response"}'
payout "vs-$RUN-drop" 0001 -H "Idempotency-Key: vs-$RUN-drop"
check "drop_response: the connection closes without an answer" test "$STATUS" = 000
by_ref "vs-$RUN-drop"; check "drop_response: the payout was created anyway" jqe '.data | length == 1' <<<"$BODY"
DROPPED_ID=$(jq -r '.data[0].id' <<<"$BODY")
payout "vs-$RUN-drop" 0001 -H "Idempotency-Key: vs-$RUN-drop"
check "drop_response: a retry with the same key returns that payout" jqe --arg id "$DROPPED_ID" '.id == $id' <<<"$BODY"

# ---- callback faults (a callback fault acts on callbacks produced while it is armed) ----
arm "$NB" '{"kind":"callback_forged"}'; payout "vs-$RUN-forged" 0001
arm "$PG" '{"kind":"callback_forged"}'; message +5016100001 "vs-$RUN-forged"; FORGED_MSG=$(jq -r .message_id <<<"$BODY")
arm "$NB" '{"kind":"callback_duplicate","copies":2}'; payout "vs-$RUN-dup" 0001
arm "$PG" '{"kind":"callback_delay","ms":3000}'; SENT=$(date +%s%3N); message +5016100001 "vs-$RUN-delay"
DELAYED_MSG=$(jq -r .message_id <<<"$BODY")
sleep 3.5; clear_faults
arm "$NB" '{"kind":"callback_drop"}'; payout "vs-$RUN-lost" 0001
sleep 3.5; clear_faults
arm "$NB" '{"kind":"callback_reorder","window_ms":5000}'; payout "vs-$RUN-reorder" 0001
sleep 3.5; clear_faults; sleep 3.5

COUNTS=$(webhooks_for "vs-$RUN-dup" | jq -r .body.id | sort | uniq -c | awk '{print $1}' | paste -sd,)
check "callback_duplicate: each webhook arrives twice ($COUNTS)" test "$COUNTS" = "2,2"
LOST=$(curl -s "$NB/_sandbox/callbacks" | jq --arg ref "vs-$RUN-lost" '[.data[] | select(.body.data.payout.reference == $ref) | .state]')
check "callback_drop: both webhooks recorded as dropped" jqe '. == ["dropped","dropped"]' <<<"$LOST"
check "callback_drop: nothing received" test -z "$(webhooks_for "vs-$RUN-lost")"
by_ref "vs-$RUN-lost"; check "callback_drop: the payout still settled" jqe '.data[0].status == "SETTLED"' <<<"$BODY"
FORGED=$(webhooks_for "vs-$RUN-forged" | head -1)
check "callback_forged: first webhook claims payout.failed" jqe '.body.type == "payout.failed"' <<<"$FORGED"
check "callback_forged: its signature does not verify" signature_fails "$FORGED"
by_ref "vs-$RUN-forged"; check "callback_forged: the payout really settled" jqe '.data[0].status == "SETTLED"' <<<"$BODY"
check "callback_reorder: payout.settled arrives before payout.processing" \
  test "$(webhooks_for "vs-$RUN-reorder" | jq -r .body.type | paste -sd,)" = "payout.settled,payout.processing"
FORGED_RECEIPT=$(receipts_for "$FORGED_MSG" | head -1)
check "callback_forged (pingly): wrong bearer token, claims undeliverable" jqe --arg a "Bearer $CALLBACK_TOKEN" \
  '.headers.authorization != $a and .body.status == "undeliverable"' <<<"$FORGED_RECEIPT"
DELAY_AT=$(receipts_for "$DELAYED_MSG" | jq -r .at)
check "callback_delay: receipt 3 s later than usual ($((DELAY_AT - SENT)) ms after the request)" test "$((DELAY_AT - SENT))" -ge 4900

# ---- logs ----
REQUESTS=$(curl -s "$NB/_sandbox/requests")
check "request log: payouts per reference countable (idempotent reference created once)" jqe --arg ref "$REF" \
  '[.data[] | select(.path == "/v1/payouts" and .body.reference == $ref and .created_id != null)] | length == 1' <<<"$REQUESTS"
check "request log: Idempotency-Key recorded" jqe --arg ref "$REF" \
  '[.data[] | select(.headers["idempotency-key"] == $ref)] | length == 3' <<<"$REQUESTS"
check "request log: dropped response recorded with status null" jqe --arg ref "vs-$RUN-drop" \
  '[.data[] | select(.body.reference? == $ref)][0] | .status == null and .created_id != null' <<<"$REQUESTS"
check "callback log: attempts with response codes" jqe \
  '[.data[] | select(.state == "delivered") | .attempts[-1].status] | length > 0 and all(. == 200)' <<<"$(curl -s "$NB/_sandbox/callbacks")"
check "pingly request log: messages per variables.loan_id countable" jqe --arg id "vs-$RUN-msg" \
  '[.data[] | select(.body.variables.loan_id? == $id and .created_id != null)] | length == 1' <<<"$(curl -s "$PG/_sandbox/requests")"
check "pingly callback log: receipt attempts with response codes" jqe \
  '[.data[] | .attempts[0].status] | index(200) != null' <<<"$(curl -s "$PG/_sandbox/callbacks")"

# ---- reset ----
call POST "$NB/_sandbox/reset"; call POST "$PG/_sandbox/reset"
EMPTY=$(for u in "$NB" "$PG"; do for p in requests callbacks faults; do curl -s "$u/_sandbox/$p" | jq -c .data; done; done | sort -u)
check "reset: logs and faults empty" test "$EMPTY" = "[]"
call GET "$NB/v1/payouts/$PAYOUT_ID" -H "Authorization: Bearer $TOKEN"; check "reset: issued tokens are gone" test "$STATUS" = 401
token; call GET "$NB/v1/payouts/$PAYOUT_ID" -H "Authorization: Bearer $TOKEN"
check "reset: payouts are gone" test "$STATUS" = 404
call GET "$PG/messages/$MESSAGE_ID" -H "X-Api-Key: $API_KEY"; check "reset: messages are gone" test "$STATUS" = 404
call POST "$NB/_sandbox/reset"

echo
if [ "$FAILS" -eq 0 ]; then echo "All checks passed."; else echo "$FAILS check(s) failed."; exit 1; fi
