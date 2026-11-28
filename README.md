# Loan disbursement challenge

This file is the whole brief. The only other reading is the two partner guides it links to.

## What you are building

A small platform that pays out a loan through a bank partner and tells the customer how it went
through a messaging partner. It has one internal service that owns the state and one integration
service per partner. The internal service and the integration services talk to each other
asynchronously. The partners call your platform back with results.

The happy path is easy. The partners also misbehave the way real ones do, and that is the
interesting part.

```mermaid
flowchart TB
    caller["Caller (us, or scripts/smoke.sh)"]
    internal["Internal service, port 8080<br/>owns the state"]
    broker[("Broker")]
    nbi["NorthBank integration"]
    pgi["Pingly integration"]
    nb["NorthBank (bank), port 8081"]
    pg["Pingly (messaging), port 8082"]

    caller -->|"POST /disbursements<br/>GET /disbursements/{loan_id}"| internal
    internal <--> broker
    broker <--> nbi
    broker <--> pgi
    nbi -->|"payouts"| nb
    nb -.->|"webhooks"| nbi
    pgi -->|"messages"| pg
    pg -.->|"delivery receipts"| pgi
```

## What is in the box

- `docker-compose.yml` starts the two partners and a Redpanda broker (Kafka API). Add your services
  below the marked line. Run `docker compose up -d --wait` to start what is already there.
- `providers/` is the code of the two partners. They run in Docker as sandboxes: NorthBank on
  `http://localhost:8081` and Pingly on `http://localhost:8082` (`northbank:8081` and `pingly:8082`
  inside the compose network). Treat them as third parties: call them, do not edit them.
- `docs/providers/northbank.md` and `docs/providers/pingly.md` are the partners' integration guides,
  with their OpenAPI files in `docs/providers/openapi/`. Everything the partners do is described there,
  including the sandbox controls you can use to make them fail.
- `scripts/smoke.sh` is a happy-path check of your platform (it needs bash and curl): it requests one
  disbursement and waits until the money is paid out and the customer has the message (up to two
  minutes: 60 seconds for each partner result). It prints `PASS` or `FAIL`, and uses
  `http://localhost:8080` unless `PLATFORM_BASE_URL` says otherwise.

NorthBank sends webhooks to the URL in `NORTHBANK_WEBHOOK_URL`, set in `docker-compose.yml`. If your
service listens somewhere else, change the default in that file to your service's URL, so a fresh clone
works with no extra step. Pingly sends each delivery receipt to the `callback_url` of the message.

The simplest setup is to run your services in the compose file, where the partners reach them by
service name. `host.docker.internal` only helps when Docker can reach ports opened on your machine;
that is not the case everywhere, for example when Docker runs on Windows and your code in WSL.

## The rules

1. Everything starts with `docker compose up` from a fresh clone. No manual step.
2. Three deployables: one internal service (owns the state, exposes the contract below, never calls a
   partner) and one integration service per partner (the only code that talks to that partner).
3. The internal service and the integration services communicate asynchronously. A broker (Redpanda,
   Kafka API) is already in the compose file; replacing it is allowed.
4. Any of your services can be restarted at any time without losing or repeating work.
5. One loan is paid out at most once. The customer gets one message per final outcome: once Pingly has
   accepted a send (`202`) it is never sent again, and no notification is silently dropped. Pingly has
   no idempotency, so a send whose answer is lost (see its Timeouts section) is a real dilemma; a short
   note in your README says how your platform handles it.
6. Once the partners are able to deliver a result, the platform reflects it within 60 seconds.
7. The payout's `reference` at NorthBank is the `loan_id`, and every Pingly message carries
   `variables.loan_id`. This is how anyone, including us, traces a loan across the partners.
8. A different shape is welcome if you explain why. Rules 1, 5, 6 and 7 and the platform contract
   below do not bend.

The code in `providers/` does not change either. Everything else is yours: language, frameworks,
storage, broker, event design, folder layout, and rules 2, 3 and 4 if you have a reason to do them
differently.

## The platform contract

The internal service listens on `http://localhost:8080`. Three endpoints, nothing else is required.

**`GET /health`** answers `200` once the platform can take requests.

**`POST /disbursements`** asks the platform to pay out a loan. It answers `2xx` as soon as the request
is accepted, without waiting for the bank, and `409` for a `loan_id` it already has. The response body
is up to you.

```json
{
  "loan_id": "loan-1001",
  "amount_minor": 125000,
  "currency": "BZD",
  "customer": { "name": "Ana Example", "phone": "+5016100001" },
  "beneficiary": { "name": "Ana Example", "account_number": "4000100001", "bank_code": "NBZ" }
}
```

`amount_minor` is in minor units: `125000` is 1,250.00. `customer.phone` is where the message goes.
`beneficiary` is the bank account that receives the money.

**`GET /disbursements/{loan_id}`** answers `200` with the current state, or `404` for a `loan_id` the
platform does not know. Extra fields are allowed.

```json
{ "loan_id": "loan-1001", "status": "DISBURSED", "notification": { "status": "DELIVERED" } }
```

| `status` | Meaning |
|---|---|
| `REQUESTED` | Accepted by the platform; the bank is not working on it yet |
| `PROCESSING` | The bank has the payout and has no final result yet |
| `DISBURSED` | Final: the bank paid the money out |
| `FAILED` | Final: the bank could not pay it out |

| `notification.status` | Meaning |
|---|---|
| `PENDING` | The customer has not been messaged yet |
| `SENT` | Pingly accepted the message |
| `DELIVERED` | Pingly delivered the message |
| `FAILED` | The message could not be delivered |

The business flow: disbursement requested → payout created at NorthBank with `reference` = `loan_id`
→ final result arrives → `DISBURSED` or `FAILED` → customer notified through Pingly with template
`loan_disbursed` or `loan_disbursement_failed` and `variables.loan_id` set → delivery receipt arrives →
`notification.status` updated. Once the partners can deliver a result, `GET /disbursements/{loan_id}`
shows it within 60 seconds.

## Language and tools

Use any language, framework and tools you like. AI tools are encouraged; see
[Working with AI](#working-with-ai).

## How we evaluate

We run your platform against the same partners, including when they misbehave, and we read your code
and your history. These are the criteria:

- **Correctness under failure**: the rules hold when the partners fail, repeat, reorder or go silent.
- **Integration design**: retries and backoff, idempotency, deduplication, ordering, reconciliation,
  callback authentication, token handling.
- **Architecture and boundaries**: partner isolation, who owns the state, the event contract, decisions
  you can justify, nothing more than the problem needs.
- **Infrastructure and operability**: compose, health checks, configuration checked at start, secrets,
  logs that let someone follow one loan, behaviour on restart.
- **Testing**: tests that prove behaviour, cover failure cases and would catch a regression.
- **Working with AI**: how you directed and checked your tools, as your sessions and history show it.
- **Development standards**: structure, naming, error handling, lint and format, commit hygiene.
- **Documentation**: whatever you choose to write, such as how to run it, decisions, trade-offs and
  what is missing.

Tests and documentation are not required beyond how to run it and the note rule 5 asks for. They count.

## Working with AI

We encourage AI tools, and how you use them is part of what we look at. Hand in the record together
with the code:

- `ai-sessions/`: the transcripts of your sessions and the log of your prompts.
- `AI_LOG.md`: a short session log your agent keeps at the repository root, as `AGENTS.md` asks.

The final code shows what you built. The sessions show how you got there: what you asked for, what you
checked, what you rejected. `AGENTS.md` and `CLAUDE.md` are yours to change and extend; how they evolve
is part of that story. Keep the section marked as part of the challenge.

Commit as you go. Your commit history shows how the work took shape; one final commit tells us much
less.

### Capturing your sessions

Run `sh scripts/collect-ai-sessions.sh` after each working session and before you hand in. It copies
your Claude Code and Codex CLI transcripts into `ai-sessions/raw/` and lists the steps for other tools.
If you use Claude Code, `.claude/settings.json` also records each prompt in `ai-sessions/prompts.jsonl`.
Read what was collected and remove any secret before you commit, but do not remove content.
[`ai-sessions/README.md`](ai-sessions/README.md) has the details.

## Time

You have one week from the day you get access to this repository to hand in your work; we do not set
an expected number of hours.

## How to submit

1. Clone this repository with `git clone`. Do not fork it on GitHub: a fork of a private repository
   disappears when your access to it ends.
2. Push the clone to a private repository of your own and work there. Commit as you go, on top of our
   history; do not squash or rewrite the commits you started from.
3. When you are done, share your repository with the account named in the message that delivered the
   challenge, or reply to that message with a zip of your working copy that includes the `.git` folder.

Before you hand in, check that `docker compose up` works from a fresh clone of your repository.

## What happens next

We review your submission and reply with the outcome.

## Questions

Ask by replying to the message that delivered the challenge. Asking is welcome and never counts
against anyone.
