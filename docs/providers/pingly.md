# Pingly Messaging API: integration guide

Pingly sends templated SMS and WhatsApp messages. You send a message, Pingly queues it, and a delivery
receipt reaches you later at the message's `callback_url`. This guide covers the sandbox. The complete
contract is in [`openapi/pingly.yaml`](openapi/pingly.yaml).

## Base URL

| Calling from | Base URL |
|---|---|
| Your machine | `http://localhost:8082` |
| A container in the compose network | `http://pingly:8082` |

`GET /health` answers `200 {"status":"ok"}` when the sandbox is up. It needs no authentication.

## Quickstart

```sh
curl -s -X POST http://localhost:8082/messages \
  -H 'X-Api-Key: sandbox-api-key' -H 'Content-Type: application/json' \
  -d '{"to":"+5016100001","channel":"sms","template":"loan_disbursed",
       "variables":{"loan_id":"loan-1001","name":"Ana Example","amount":"1,250.00 BZD"},
       "callback_url":"http://host.docker.internal:9081/webhooks/pingly"}'
```

```json
{"message_id":"msg_861d9a1284a144d0","status":"queued"}
```

About two seconds later Pingly posts the delivery receipt to the `callback_url`. To watch it during
the quickstart, listen on port 9081 of your machine:

```http
POST /webhooks/pingly
Content-Type: application/json
Authorization: Bearer sandbox-callback-token

{"message_id":"msg_861d9a1284a144d0","status":"delivered","occurred_at":"2026-11-28T00:02:49.481Z"}
```

## Authentication

Send the API key in the `X-Api-Key` header on every `/messages` call. A missing or wrong key answers
`401` with code `unauthorized`. The sandbox key is `sandbox-api-key`.

## Messages

### Send a message

`POST /messages`

| Field | Rules | Meaning |
|---|---|---|
| `to` | Required, E.164 phone number such as `+5016100001` | Who gets the message |
| `channel` | Required, `sms` or `whatsapp` | How it is sent |
| `template` | Required, `loan_disbursed` or `loan_disbursement_failed` | Which text is sent |
| `variables` | Required, object whose values are strings | Values for the template. Pingly does not check them against the template: any string values are accepted and kept as sent |
| `callback_url` | Required, `http` or `https` URL | Where the delivery receipt for this message goes |

Pingly answers `202 {"message_id": "...", "status": "queued"}` and sends the message.

There is no idempotency: every accepted `POST /messages` sends one more message, even when its body is
the same as an earlier one.

### The message object

`GET /messages/{message_id}` returns the message, or `404` with code `not_found`. Messages can only be
read by `message_id`.

```sh
curl -s http://localhost:8082/messages/msg_9a63b1384e914218 -H 'X-Api-Key: sandbox-api-key'
```

```json
{"message_id":"msg_9a63b1384e914218","to":"+5016109999","channel":"whatsapp","template":"loan_disbursement_failed","variables":{"loan_id":"loan-1002"},"callback_url":"http://host.docker.internal:9081/webhooks/pingly","status":"undeliverable","reason":"NUMBER_UNREACHABLE","created_at":"2026-11-28T00:02:47.485Z","updated_at":"2026-11-28T00:02:49.494Z"}
```

| Field | Meaning |
|---|---|
| `message_id` | Pingly's message id |
| `to`, `channel`, `template`, `variables`, `callback_url` | As you sent them |
| `status` | `queued`, then `delivered` or `undeliverable` |
| `reason` | `NUMBER_UNREACHABLE` when `undeliverable`, otherwise `null` |
| `created_at`, `updated_at` | ISO 8601 timestamps |

`delivered` and `undeliverable` are final. In the sandbox the outcome is known about 2 seconds after
the message is accepted (see [Test numbers](#test-numbers)).

## Test numbers

| `to` ends with | Outcome |
|---|---|
| `9999` | `undeliverable` with reason `NUMBER_UNREACHABLE` |
| anything else | `delivered` |

## Delivery receipts

Each message gets one receipt, posted to its `callback_url`:

| Field | Meaning |
|---|---|
| `message_id` | The message the receipt is about |
| `status` | `delivered` or `undeliverable` |
| `reason` | Only when `undeliverable`: `NUMBER_UNREACHABLE` |
| `occurred_at` | When the outcome happened |

```json
{"message_id":"msg_9a63b1384e914218","status":"undeliverable","reason":"NUMBER_UNREACHABLE","occurred_at":"2026-11-28T00:02:49.495Z"}
```

### Authenticate the receipt

Receipts carry `Authorization: Bearer <callback token>`, not a signature. The sandbox token is
`sandbox-callback-token`, set by the `PINGLY_CALLBACK_TOKEN` environment variable of the `pingly`
service in `docker-compose.yml`. Answer a receipt with a missing or wrong token with `401` and do not
act on it.

### Answer and delivery

Answer with any `2xx` within 5 seconds. Delivery works like this:

- **At least once.** The same receipt can arrive more than once. Duplicates are identical.
- **Any order.** Receipts for different messages are not guaranteed to arrive in the order the
  messages were sent.
- **Retries.** A receipt answered with a non-`2xx` status, not answered, or answered after more than 5
  seconds is retried 1, 2, 4, 8 and 16 seconds after each failed attempt. After 6 attempts it is
  dropped and not sent again. `GET /messages/{message_id}` always gives the current status.

## Rate limits

Pingly accepts 10 requests per second per API key, counted in one-second windows. Every authenticated
call to `POST /messages` and `GET /messages/{message_id}` counts, reads included. Over the limit the
answer is `429` with a `Retry-After` header in seconds, and nothing is sent:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 1

{"errors":[{"code":"rate_limited","detail":"Too many requests, retry after 1 s"}]}
```

## Timeouts

A request that times out, or whose connection closes before you get an answer, may still have sent
the message. Its `message_id` is then unknown to you. A request answered `429`, `500` or `503` sent
nothing.

## Errors

Pingly errors are a list, one entry per problem. `field` is present when the error is about one field:

```json
{"errors":[{"code":"invalid_field","field":"to","detail":"E.164 phone number, such as +5016100001"},{"code":"invalid_field","field":"channel","detail":"one of sms, whatsapp"}]}
```

| Status | `code` | Meaning |
|---|---|---|
| `401` | `unauthorized` | Missing or invalid `X-Api-Key` |
| `404` | `not_found` | No message with this id |
| `422` | `invalid_body` | The body is not valid JSON |
| `422` | `invalid_field` | A field is invalid; one entry per field |
| `429` | `rate_limited` | Too many requests; wait `Retry-After` seconds. Nothing was sent |
| `500` | `internal_error` | Something failed on Pingly's side. Nothing was sent |
| `503` | `service_unavailable` | Pingly is down. Nothing was sent |

## Sandbox

With no fault armed, the sandbox behaves exactly as this guide describes. Like any sandbox it can also
be unstable, and you can make it unstable on purpose with the controls below to test how your
integration handles failure. The `/_sandbox` endpoints need no authentication and are never faulted,
logged or rate-limited.

### Request log

`GET /_sandbox/requests` returns `{"data": [entry, ...]}`, one entry per API call received, oldest
first:

| Field | Meaning |
|---|---|
| `id` | Position in the log, from 1 |
| `at` | When the request arrived |
| `method`, `path` | HTTP method, and path with query string |
| `headers` | Only `idempotency-key`, `authorization`, `x-api-key` and `content-type`, when sent |
| `body` | Parsed JSON body, the raw text otherwise, `null` when empty |
| `status` | Status sent back; `null` when no answer was sent |
| `created_id` | Id of the message this request created, otherwise `null` |

### Callback log

`GET /_sandbox/callbacks` returns `{"data": [record, ...]}`, one record per receipt produced:

| Field | Meaning |
|---|---|
| `id` | Position in the log |
| `target` | The `callback_url` the receipt goes to |
| `body` | The receipt |
| `forged` | `true` for a receipt sent by the `callback_forged` fault |
| `state` | `scheduled`, `held`, `retrying`, `delivered`, `failed` (all attempts used) or `dropped` (never sent) |
| `attempts` | One entry per attempt: `at`, `status` (`null` when there was no answer), `error` (why there was no answer, such as `timeout` or `ECONNREFUSED`), `duration_ms`, and `headers` (the `Authorization` header sent) |

### Reset

`POST /_sandbox/reset` answers `204` and returns the sandbox to a fresh start: messages, rate-limit
counters, logs, faults and pending receipts are all cleared. A call still held by the `latency` fault
when the reset happens is answered `503` and sends nothing.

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
| `latency` | `ms` (required) | Every API call is processed and answered `ms` later, even when the caller has already given up: a call that sends a message still sends it, and its receipt is still sent |
| `drop_response` | `count` (default 1) | The next `count` accepted `POST /messages` send their message and the connection is closed with no answer |
| `rate_limit` | `count` (default 1), `retry_after_s` (default 2) | The next `count` authenticated `POST /messages` get `429` with `Retry-After` set to `retry_after_s`. Nothing is sent |
| `callback_duplicate` | `copies` (default 2, at least 2) | Every receipt is delivered `copies` times, each copy with its own retries |
| `callback_delay` | `ms` (required) | Every receipt is sent `ms` later than usual |
| `callback_reorder` | `window_ms` (default 5000) | Receipts are held; `window_ms` after the first one is held, all held receipts are sent newest first |
| `callback_drop` | none | Receipts are never sent; they appear in the callback log as `dropped` |
| `callback_forged` | none | The next message sent also gets one extra receipt, sent right after the send answer, with a wrong bearer token and claiming the opposite outcome. It is sent once, with no retry |

`outage`, `error_rate` and `latency` act on every API call. `drop_response` and `rate_limit` act on
`POST /messages`. The `callback_*` faults act on receipts produced while they are armed.
`drop_response`, `rate_limit` and `callback_forged` are used up as they act; the others stay armed
until cleared, reset, or, for `outage`, the end of `duration_ms`.

```sh
curl -s -X POST http://localhost:8082/_sandbox/faults -H 'Content-Type: application/json' \
  -d '{"kind":"rate_limit","count":3}'
```

```json
{"id":"flt_b12387c3","kind":"rate_limit","armed_at":"2026-11-28T00:07:41.959Z","count":3,"retry_after_s":2}
```

```sh
curl -s -X DELETE http://localhost:8082/_sandbox/faults
```

## Sandbox values

These values are fixed and public. They are not secrets.

| What | Value |
|---|---|
| API key | `sandbox-api-key` (`PINGLY_API_KEY`) |
| Callback token | `sandbox-callback-token` (`PINGLY_CALLBACK_TOKEN`) |
| Rate limit | 10 requests per second per API key |

Both are environment variables of the `pingly` service in `docker-compose.yml`. Messages live in
memory and are lost when the sandbox restarts.

## Release notes

**1.0.0**

- Templated SMS and WhatsApp messages with delivery receipts authenticated by a bearer token.
- Receipts delivered at least once, with up to 5 retries.
- Rate limit of 10 requests per second per API key.
- Sandbox controls: request and callback logs, reset, and faults.
