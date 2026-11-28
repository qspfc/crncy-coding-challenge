# Sandbox partners

This folder stands in for two external partners. Leave it unchanged: treat it like a third-party
sandbox you can call but not edit.

- **NorthBank** (port 8081): payouts to bank accounts, OAuth client credentials, signed webhooks.
- **Pingly** (port 8082): SMS and WhatsApp messages, API key, delivery receipts with a bearer token.

One image runs both; `PROVIDER=northbank|pingly` picks which. State lives in memory and is lost on
restart. The API contracts are in `docs/providers/openapi/`.

## Run

```sh
docker compose up -d --wait northbank pingly
```

## Fixed sandbox values

| What | Value |
|---|---|
| NorthBank client id / secret | `sandbox-client` / `sandbox-client-secret` |
| NorthBank webhook signing secret | `sandbox-webhook-secret` |
| NorthBank webhook URL | `NORTHBANK_WEBHOOK_URL`, default `http://host.docker.internal:9081/webhooks/northbank` |
| Pingly API key | `sandbox-api-key` |
| Pingly callback token | `sandbox-callback-token` |
| Access token lifetime | 300 seconds |
| Payout timeline | `PROCESSING` after 1 s, final state after 3 s; account ending `0004`: final after 20 s |
| Payout outcome by account ending | `0001` settles, `0002` fails `INSUFFICIENT_FUNDS`, `0003` fails `ACCOUNT_CLOSED`, `0004` settles late, anything else settles |
| Pingly receipt | 2 s after the message is accepted; a number ending `9999` is `undeliverable` (`NUMBER_UNREACHABLE`) |
| Pingly rate limit | 10 requests per second per API key, one-second windows, `Retry-After: 1` |
| Callback retries (both) | after a non-2xx, no answer, or an answer slower than 5 s: retried 1, 2, 4, 8 and 16 s later, then dropped (6 attempts) |

The credentials are sandbox values, not secrets. They and the webhook URL are environment variables
of `docker-compose.yml`, so a `.env` file can override them. The timings are fixed.

## Sandbox controls

Both partners expose the same controls, described field by field in the OpenAPI files:

| Endpoint | Does |
|---|---|
| `GET /_sandbox/requests` | Every API request received: method, path, selected headers, body, time, status, id created |
| `GET /_sandbox/callbacks` | Every callback produced: target, body, state, each attempt with its response code |
| `POST /_sandbox/reset` | Back to a fresh start: objects, keys, tokens, logs, faults, pending callbacks; a call still held by `latency` gets `503` |
| `GET`, `POST`, `DELETE /_sandbox/faults` | List, arm, clear faults |

Fault kinds: `outage`, `error_rate`, `latency`, `drop_response`, `callback_duplicate`,
`callback_delay`, `callback_reorder`, `callback_drop`, `callback_forged`, `token_expire` (NorthBank
only) and `rate_limit` (Pingly only). Example:

```sh
curl -X POST localhost:8081/_sandbox/faults -H 'Content-Type: application/json' \
  -d '{"kind":"outage","duration_ms":20000}'
```

With no fault armed, every call behaves as described above.

## Develop

Node 22.

```sh
npm ci
npm test                         # Vitest, about 10 s
npm run typecheck
scripts/verify-sandbox.sh        # checks the running containers end to end, about a minute
```

`src/sandbox.ts` holds what both partners share (logs, callback delivery, faults);
`src/northbank.ts` and `src/pingly.ts` hold each partner's API.
