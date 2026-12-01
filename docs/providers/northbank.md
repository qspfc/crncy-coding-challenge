# NorthBank Payouts API: integration guide

NorthBank sends money to bank accounts. You create a payout, NorthBank works on it, and the result
reaches you as a signed webhook. This guide covers the sandbox. The complete contract is in
[`openapi/northbank.yaml`](openapi/northbank.yaml).

## Base URL

| Calling from | Base URL |
|---|---|
| Your machine | `http://localhost:8081` |
| A container in the compose network | `http://northbank:8081` |

`GET /health` answers `200 {"status":"ok"}` when the sandbox is up. It needs no authentication.

## Quickstart

Get an access token:

```sh
curl -s -X POST http://localhost:8081/oauth/token \
  -d grant_type=client_credentials -d client_id=sandbox-client -d client_secret=sandbox-client-secret
```

```json
{"access_token":"1d61b892ec459bd0a67d0a126a6df0cbf35e7a057c745cea","token_type":"Bearer","expires_in":300}
```

Create a payout with it:

```sh
TOKEN=$(curl -s -X POST http://localhost:8081/oauth/token \
  -d grant_type=client_credentials -d client_id=sandbox-client -d client_secret=sandbox-client-secret \
  | sed -E 's/.*"access_token":"([^"]+)".*/\1/')

curl -s -X POST http://localhost:8081/v1/payouts \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: loan-1001' \
  -d '{"reference":"loan-1001","amount_minor":125000,"currency":"BZD",
       "beneficiary":{"name":"Ana Example","account_number":"4000100001","bank_code":"NBZ"}}'
```

```json
{"id":"po_00f3c593d4fa4534","reference":"loan-1001","amount_minor":125000,"currency":"BZD","beneficiary":{"name":"Ana Example","account_number":"4000100001","bank_code":"NBZ"},"status":"PENDING","failure_reason":null,"created_at":"2026-11-28T00:02:34.127Z","updated_at":"2026-11-28T00:02:34.127Z"}
```

About a second later a `payout.processing` webhook goes to `NORTHBANK_WEBHOOK_URL`, and about three
seconds after the payout was accepted a `payout.settled` webhook follows. To watch them during the
quickstart, listen on port 9081 of your machine: the default URL is
`http://host.docker.internal:9081/webhooks/northbank`.

## Authentication

NorthBank uses OAuth 2.0 client credentials. `POST /oauth/token` takes a form body with
`grant_type=client_credentials`, and the client id and secret either in the form (`client_id`,
`client_secret`) or as HTTP Basic authentication:

```sh
curl -s -X POST http://localhost:8081/oauth/token -u sandbox-client:sandbox-client-secret \
  -d grant_type=client_credentials
```

The answer is `{access_token, token_type, expires_in}`. Send the token as
`Authorization: Bearer <access_token>` on every `/v1` call.

A token lives 300 seconds (`expires_in`). Treat that as an upper bound: a token can be revoked before
it expires. Any call made with a missing, unknown or expired token answers `401` with code
`invalid_token`; get a new token and send the call again.

| Status | Body | When |
|---|---|---|
| `400` | `{"error":"unsupported_grant_type","error_description":"grant_type must be client_credentials"}` | `grant_type` is missing or not `client_credentials` |
| `401` | `{"error":"invalid_client","error_description":"Unknown client or wrong secret"}` | Wrong client id or secret |

## Payouts

### Create a payout

`POST /v1/payouts`

| Field | Rules | Meaning |
|---|---|---|
| `reference` | Required, 1 to 64 characters | Your identifier for the payout. NorthBank stores it and lets you search by it; it does not check that it is unique |
| `amount_minor` | Required, positive integer | Amount in minor units: `125000` is 1,250.00 |
| `currency` | Required, three capital letters | ISO 4217 code, for example `BZD`. The sandbox checks the format only, not the ISO 4217 list |
| `beneficiary.name` | Required, non-empty | Account holder |
| `beneficiary.account_number` | Required, non-empty | Account that receives the money |
| `beneficiary.bank_code` | Required, non-empty | Bank of that account |

NorthBank answers `202` with the payout in status `PENDING`. The result comes later by webhook.
Send an `Idempotency-Key` header to make retries safe (see [Idempotency](#idempotency)).

### The payout object

| Field | Meaning |
|---|---|
| `id` | NorthBank's payout id, such as `po_00f3c593d4fa4534` |
| `reference`, `amount_minor`, `currency`, `beneficiary` | As you sent them |
| `status` | `PENDING`, `PROCESSING`, `SETTLED` or `FAILED` |
| `failure_reason` | `INSUFFICIENT_FUNDS` or `ACCOUNT_CLOSED` when `FAILED`, otherwise `null` |
| `created_at`, `updated_at` | ISO 8601 timestamps |

A payout moves `PENDING` → `PROCESSING` → `SETTLED` or `FAILED`, never backwards. `SETTLED` and
`FAILED` are final: a final payout never changes again.

In the sandbox a payout moves to `PROCESSING` about 1 second after it is accepted and reaches its final
state about 3 seconds after it is accepted. The outcome depends on the account (see
[Test accounts](#test-accounts)).

### Read payouts

`GET /v1/payouts/{id}` returns one payout, or `404` with code `not_found`.

`GET /v1/payouts?reference=<reference>` returns every payout with that reference, as
`{"data": [payout, ...]}`; the list is empty when there is none. Without `reference` it returns every
payout.

```sh
curl -s 'http://localhost:8081/v1/payouts?reference=loan-1001' -H "Authorization: Bearer $TOKEN"
```

```json
{"data":[{"id":"po_00f3c593d4fa4534","reference":"loan-1001","amount_minor":125000,"currency":"BZD","beneficiary":{"name":"Ana Example","account_number":"4000100001","bank_code":"NBZ"},"status":"SETTLED","failure_reason":null,"created_at":"2026-11-28T00:02:34.127Z","updated_at":"2026-11-28T00:02:37.128Z"}]}
```

These reads always give the current state, whatever happened to the webhooks.

## Test accounts

The outcome of a sandbox payout depends on the last four digits of `beneficiary.account_number`:

| Account ends with | Outcome |
|---|---|
| `0001` | `SETTLED` after about 3 seconds |
| `0002` | `FAILED` with `failure_reason` `INSUFFICIENT_FUNDS` |
| `0003` | `FAILED` with `failure_reason` `ACCOUNT_CLOSED` |
| `0004` | `SETTLED` after about 20 seconds |
| anything else | `SETTLED` after about 3 seconds |

## Idempotency

`POST /v1/payouts` accepts an optional `Idempotency-Key` header.

- Same key, same body: you get the first response again (the payout as it was created, status
  `PENDING`), and no new payout is created. Field order in the body does not matter. Read the payout
  to see its current status.
- Same key, different body: `409` with code `idempotency_key_reused`. Nothing is created.
- No key: every accepted request creates a new payout.

Keys are kept until the sandbox is reset.

## Timeouts

A request that times out, or whose connection closes before you get an answer, may still have been
processed. Send it again with the same `Idempotency-Key`, or look the payout up with
`GET /v1/payouts?reference=`. A request answered `500` or `503` was not processed.

## Webhooks

NorthBank sends every payout event to one URL, set by the `NORTHBANK_WEBHOOK_URL` environment variable
of the `northbank` service in `docker-compose.yml`. The default is
`http://host.docker.internal:9081/webhooks/northbank`; point it at your service, for example
`http://<your-service>:<port>/<path>` inside the compose network.

| `type` | Sent when the payout moves to |
|---|---|
| `payout.processing` | `PROCESSING` |
| `payout.settled` | `SETTLED` |
| `payout.failed` | `FAILED` |

```http
POST /webhooks/northbank
Content-Type: application/json
X-NorthBank-Signature: t=1795824155,v1=49f918be679de396eeaccc6cb4bc03ef873eb990803458377af0bb08ff2c5476

{"id":"evt_90b786412c374c42","type":"payout.processing","created_at":"2026-11-28T00:02:35.127Z","data":{"payout":{"id":"po_00f3c593d4fa4534","reference":"loan-1001","amount_minor":125000,"currency":"BZD","beneficiary":{"name":"Ana Example","account_number":"4000100001","bank_code":"NBZ"},"status":"PROCESSING","failure_reason":null,"created_at":"2026-11-28T00:02:34.127Z","updated_at":"2026-11-28T00:02:35.127Z"}}}
```

| Field | Meaning |
|---|---|
| `id` | Event id. Retries and duplicates of an event keep the same id |
| `type` | One of the types above |
| `created_at` | When the event happened |
| `data.payout` | The payout as it was right after the change |

### Verify the signature

Every webhook carries `X-NorthBank-Signature: t=<unix seconds>,v1=<hex>`. To verify it:

1. Split the header into `t` and `v1`.
2. Compute `hex(HMAC-SHA256(signing secret, t + "." + raw body))` over the body bytes exactly as
   received, before any JSON parsing.
3. Compare the result with `v1` in constant time.

```sh
printf '%s.%s' "$t" "$raw_body" | openssl dgst -sha256 -hmac "$NORTHBANK_WEBHOOK_SECRET"
```

The sandbox signing secret is `sandbox-webhook-secret`. Each delivery attempt is signed again, with a
fresh `t`. Answer a webhook whose signature does not verify with `401` and do not act on it.

### Answer and delivery

Answer with any `2xx` within 5 seconds. Delivery works like this:

- **At least once.** The same event can arrive more than once. Duplicates carry the same `id`.
- **Unordered.** Events for one payout can arrive in any order, `payout.settled` before
  `payout.processing` included. `data.payout.status` tells you where the payout is.
- **Retries.** A webhook answered with a non-`2xx` status, not answered, or answered after more than 5
  seconds is retried 1, 2, 4, 8 and 16 seconds after each failed attempt. After 6 attempts it is
  dropped and not sent again. The reads in [Read payouts](#read-payouts) always give the current state.

## Errors

API errors have this shape. The token endpoint answers a bad grant type or wrong credentials in the
OAuth shape shown in [Authentication](#authentication), and its `500` and `503` in this shape:

```json
{"error":{"code":"validation_error","message":"The payout request is invalid","details":[{"field":"amount_minor","issue":"required, positive integer in minor units"},{"field":"currency","issue":"required, ISO 4217 code such as BZD"}]}}
```

| Status | `code` | Meaning |
|---|---|---|
| `401` | `invalid_token` | Missing, unknown or expired token. Get a new one |
| `404` | `not_found` | No payout with this id |
| `409` | `idempotency_key_reused` | The `Idempotency-Key` was used with a different body |
| `422` | `validation_error` | Invalid JSON or invalid fields; `details` lists each `field` and `issue` |
| `500` | `internal_error` | Something failed on NorthBank's side. Nothing was created |
| `503` | `service_unavailable` | NorthBank is down. Nothing was created |

Retry `500` and `503` with backoff. A `4xx` will not succeed if sent again unchanged, except `401`
after you get a new token.

## Rate limits

The NorthBank sandbox does not rate-limit calls.

## Sandbox

With no fault armed, the sandbox behaves exactly as this guide describes. Like any sandbox it can also
be unstable, and you can make it unstable on purpose with the controls below to test how your
integration handles failure. The `/_sandbox` endpoints need no authentication and are never faulted
or logged.

### Request log

`GET /_sandbox/requests` returns `{"data": [entry, ...]}`, one entry per API call received, oldest
first:

| Field | Meaning |
|---|---|
| `id` | Position in the log, from 1 |
| `at` | When the request arrived |
| `method`, `path` | HTTP method, and path with query string |
| `headers` | Only `idempotency-key`, `authorization`, `x-api-key` and `content-type`, when sent |
| `body` | Parsed JSON or form body, the raw text otherwise, `null` when empty |
| `status` | Status sent back; `null` when no answer was sent |
| `created_id` | Id of the payout this request created, otherwise `null` |

```json
{"id":2,"at":"2026-11-28T00:02:34.093Z","method":"POST","path":"/oauth/token","headers":{"content-type":"application/x-www-form-urlencoded"},"body":{"grant_type":"client_credentials","client_id":"x","client_secret":"y"},"status":401,"created_id":null}
```

### Callback log

`GET /_sandbox/callbacks` returns `{"data": [record, ...]}`, one record per webhook produced:

| Field | Meaning |
|---|---|
| `id` | Position in the log |
| `target` | URL the webhook goes to |
| `body` | The webhook event |
| `forged` | `true` for a webhook sent by the `callback_forged` fault |
| `state` | `scheduled`, `held`, `retrying`, `delivered`, `failed` (all attempts used) or `dropped` (never sent) |
| `attempts` | One entry per attempt: `at`, `status` (`null` when there was no answer), `error` (why there was no answer, such as `timeout` or `ECONNREFUSED`), `duration_ms`, and `headers` (the signature sent) |

### Reset

`POST /_sandbox/reset` answers `204` and returns the sandbox to a fresh start: payouts, idempotency
keys, tokens, logs, faults and pending webhooks are all cleared. Get a new token after a reset. A call
still held by the `latency` fault when the reset happens is answered `503` and creates nothing.

### Faults

| Call | Does |
|---|---|
| `GET /_sandbox/faults` | Lists the armed faults as `{"data": [fault, ...]}` |
| `POST /_sandbox/faults` | Arms one fault; answers `201` with the fault, its `id`, `armed_at` and every parameter with its default |
| `DELETE /_sandbox/faults` | Clears every fault; answers `204` |

One fault per kind is armed at a time; arming a kind again replaces it. An unknown kind or a bad
parameter answers `422` with code `validation_error`.

| `kind` | Parameters | Effect |
|---|---|---|
| `outage` | `duration_ms` (required), `mode`: `503` (default) or `hang` | Every API call fails for `duration_ms` after arming. `503` answers at once; `hang` answers nothing and closes the connection when the outage ends. Nothing is processed |
| `error_rate` | `rate` (required, above 0 and up to 1), `seed` (default 1) | Each API call fails with `500` with probability `rate`, without being processed. The same `seed` fails the same calls in the same order |
| `latency` | `ms` (required) | Every API call is processed and answered `ms` later, even when the caller has already given up: a call that creates a payout still creates it, and its webhooks are still sent |
| `drop_response` | `count` (default 1) | The next `count` accepted `POST /v1/payouts` are processed (a new payout, or the replay of an `Idempotency-Key`) and the connection is closed with no answer |
| `callback_duplicate` | `copies` (default 2, at least 2) | Every webhook is delivered `copies` times, each copy with its own retries |
| `callback_delay` | `ms` (required) | Every webhook is sent `ms` later than usual |
| `callback_reorder` | `window_ms` (default 5000) | Webhooks are held; `window_ms` after the first one is held, all held webhooks are sent newest first. For example, for a single payout to a 3-second account with the default window, its `payout.settled` arrives before its `payout.processing` |
| `callback_drop` | none | Webhooks are never sent; they appear in the callback log as `dropped` |
| `callback_forged` | none | The next payout created also gets one extra webhook, sent right after the create answer, with a wrong signature and claiming the opposite final state. It is sent once, with no retry |
| `token_expire` | none | Every token issued so far expires at once. Nothing stays armed; new tokens work as usual |

`outage`, `error_rate` and `latency` act on every API call, `/oauth/token` included. The `callback_*`
faults act on webhooks produced while they are armed. `drop_response` and `callback_forged` are used
up as they act; the others stay armed until cleared, reset, or, for `outage`, the end of
`duration_ms`.

```sh
curl -s -X POST http://localhost:8081/_sandbox/faults -H 'Content-Type: application/json' \
  -d '{"kind":"outage","duration_ms":20000}'
```

```json
{"id":"flt_8e907d62","kind":"outage","armed_at":"2026-11-28T00:03:01.817Z","duration_ms":20000,"mode":"503"}
```

```sh
curl -s -X DELETE http://localhost:8081/_sandbox/faults
```

## Sandbox values

These values are fixed and public. They are not secrets.

| What | Value |
|---|---|
| Client id | `sandbox-client` |
| Client secret | `sandbox-client-secret` |
| Webhook signing secret | `sandbox-webhook-secret` |
| Webhook URL | `NORTHBANK_WEBHOOK_URL`, default `http://host.docker.internal:9081/webhooks/northbank` |
| Token lifetime | 300 seconds |

The credentials and the webhook URL are environment variables of the `northbank` service in
`docker-compose.yml`. Payouts, tokens and keys live in memory and are lost when the sandbox restarts.

## Release notes

**1.0.0**

- Payouts with OAuth 2.0 client credentials, optional `Idempotency-Key`, and search by `reference`.
- Signed webhooks for every status change, delivered at least once, with up to 5 retries. Each
  attempt is signed with a fresh timestamp.
- Sandbox controls: request and callback logs, reset, and faults.
