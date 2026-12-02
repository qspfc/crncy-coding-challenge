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
  `providers/scripts/verify-sandbox.sh` checks the partners themselves and is optional. It resets both
  sandboxes and listens on port 9081 of your machine for their callbacks, so it only works while
  `NORTHBANK_WEBHOOK_URL` still points there.
- `docs/providers/northbank.md` and `docs/providers/pingly.md` are the partners' integration guides,
  with their OpenAPI files in `docs/providers/openapi/`. Everything the partners do is described there,
  including the sandbox controls you can use to make them fail.
- `scripts/smoke.sh` is a happy-path check of your platform (it needs bash and curl): it requests one
  disbursement and waits until the money is paid out and the customer has the message (up to two
  minutes: 60 seconds for each partner result). It prints `PASS` or `FAIL`, and uses
  `http://localhost:8080` unless `PLATFORM_BASE_URL` says otherwise.

The stack uses four ports on your machine: 8080 (your platform), 8081 (NorthBank), 8082 (Pingly) and
19092 (Redpanda).

NorthBank sends webhooks to the URL in `NORTHBANK_WEBHOOK_URL`, set in `docker-compose.yml`. If your
service listens somewhere else, change the default in that file to your service's URL, so a fresh clone
works with no extra step. Pingly sends each delivery receipt to the `callback_url` of the message.

The simplest setup is to run your services in the compose file, where the partners reach them by
service name. `host.docker.internal` only helps when Docker can reach ports opened on your machine;
that is not the case everywhere, for example when Docker runs on Windows and your code in WSL.

## The rules

1. Everything starts with `docker compose up` from a fresh clone. No manual step. Once the images are
   built, the platform is up in about two minutes on a normal machine.
2. Three deployables: one internal service (owns the state, exposes the contract below, never calls a
   partner) and one integration service per partner (the only code that talks to that partner).
3. The internal service and the integration services communicate asynchronously. A broker (Redpanda,
   Kafka API) is already in the compose file; replacing it is allowed.
4. Any of your services can be restarted at any time without losing or repeating work. After a restart,
   `GET /health` answers `200` again within 60 seconds.
5. One loan is paid out at most once. The customer gets one message per final outcome: once the
   platform has seen Pingly accept a send (`202`) it is never sent again, and no notification is
   silently dropped. Pingly has no idempotency, so a send whose answer is lost (see its Timeouts
   section) is a real dilemma with no single right answer; a short note in your README says how your
   platform handles it, which risk that takes and why.
6. The platform reflects a partner's result within 60 seconds of the later of two moments: the partner
   can deliver the result, and the partner can be asked for it. A lost webhook or receipt does not stop
   the clock.
7. The payout's `reference` at NorthBank is the `loan_id`, and every Pingly message carries
   `variables.loan_id`. This is how anyone, including us, traces a loan across the partners.
8. A different shape is welcome if you explain why. Rules 1, 4, 5, 6 and 7 and the platform contract
   below do not bend.

The code in `providers/` does not change either. Everything else is yours: language, frameworks,
storage, broker, event design, folder layout, and rules 2 and 3 if you have a reason to do them
differently.

## The platform contract

The internal service listens on `http://localhost:8080`. Three endpoints, nothing else is required.

**`GET /health`** answers `200` once the platform can take requests.

**`POST /disbursements`** asks the platform to pay out a loan. It answers `2xx` as soon as the request
is accepted, without waiting for the bank. It answers `409` for any `loan_id` it has already accepted:
when two requests for the same loan arrive together, one is accepted and the other gets `409`, and an
identical replay gets `409` too. The response body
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

An invalid body is answered `400` or `422`, and nothing is stored or sent, even when its `loan_id` is
already known. Invalid means a field of the example above is missing or has the wrong type, `loan_id`
is empty, blank or longer than 64 characters (NorthBank's limit for `reference`), or `amount_minor` is
not a positive integer up to `1000000000000` (10^12).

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
`notification.status` updated. `GET /disbursements/{loan_id}` shows each result within the 60 seconds
of rule 6.

## Language and tools

Use any language, framework and tools you like. AI tools are encouraged; see
[Working with AI](#working-with-ai).

## How we evaluate

We run your platform against the same partners, including when they misbehave, and we read your code
and your history. These are the criteria, with the weight of each out of 100:

- **Correctness under failure** (15): the rules hold when the partners fail, repeat, reorder or go
  silent.
- **Integration design** (10): retries and backoff, idempotency, deduplication, ordering,
  reconciliation, callback authentication, token handling.
- **Architecture and boundaries** (10): partner isolation, who owns the state, the event contract,
  decisions you can justify, nothing more than the problem needs.
- **Infrastructure and operability** (10): compose, health checks, configuration checked at start,
  secrets, logs that let someone follow one loan, behaviour on restart.
- **Testing** (20): tests that prove behaviour, cover failure cases and would catch a regression.
- **Working with AI** (15): how you directed and checked your tools, as your sessions and history
  show it.
- **Development standards** (10): structure, naming, error handling, lint and format, commit hygiene.
- **Documentation** (10): whatever you choose to write, such as how to run it, decisions, trade-offs
  and what is missing.

Tests and documentation are not required beyond how to run it and the note rule 5 asks for. They carry
real weight all the same, as the list shows.

To advance, we need to see your own judgement: how you directed and checked your tools, and the
decisions you made where the brief leaves the choice to you, such as the dilemma in rule 5.

## Working with AI

We encourage AI tools, and how you use them is part of what we look at. Hand in the record together
with the code:

- `ai-sessions/`: the transcripts of your sessions and the log of your prompts.
- `AI_LOG.md`: a short session log your agent keeps at the repository root, as `AGENTS.md` asks. If
  your tool does not read `AGENTS.md` (web chat, some IDE modes), write the entries yourself.

If you used little or no AI, say so in one line in `ai-sessions/README.md`.

The final code shows what you built. The sessions show how you got there: what you asked for, what you
checked, what you rejected. `AGENTS.md` and `CLAUDE.md` are yours to change and extend; how they evolve
is part of that story. Keep the section marked as part of the challenge.

Commit as you go. Your commit history shows how the work took shape; one final commit tells us much
less.

### Capturing your sessions

Run `sh scripts/collect-ai-sessions.sh` after each working session and before you hand in. It copies
your Claude Code and Codex CLI transcripts into `ai-sessions/raw/`, and other tools' when the hook below
learns where they are, and lists the steps for the rest. If you use Claude Code, a hook in
`.claude/settings.json` also records every prompt you type, word for word and with the local path of
your project, in `ai-sessions/prompts.jsonl`; Cursor and the Devin CLI can run it too. If you prefer to
hand in your transcripts another way, or your editor misbehaves with the hook, delete
`.claude/settings.json` to turn it off. Read what was collected and remove any secret before you
commit (personal data too, if you wish), but do not remove content.
[`ai-sessions/README.md`](ai-sessions/README.md) has the details.

## Time

You have one week from the day you receive the challenge to hand in your work; we do not set an
expected number of hours.

## How to submit

1. Clone this repository with `git clone`. Do not use "Download ZIP": we check that your work sits on
   top of our released commit, and a download has no history. Do not fork it on GitHub either: a fork
   of a public repository is public too, and your work should stay private.
2. Push the clone to a private repository of your own and work there. Commit as you go, on top of our
   history; do not squash or rewrite the commits you started from.
3. When you are done, email [emartim@crncy-group.com](mailto:emartim@crncy-group.com) with one of:
   - the link to your repository, after giving the GitHub accounts `erickmartim` and `MarceloCFerraz`
     read access to it;
   - a zip that includes the `.git` folder. Make it from a fresh clone in a folder outside your working
     copy, so local files such as `.env` stay out: `git clone <your repository> submission`, then
     `zip -r submission.zip submission`. (`git archive` leaves `.git` out.) If the zip is too large to
     attach, send a link to download it.

Before you hand in, check that `docker compose up` works from a fresh clone of your repository.

## What happens next

We review your submission and reply with the outcome.

## Questions

Ask by email to [emartim@crncy-group.com](mailto:emartim@crncy-group.com) or by replying to the message that
delivered the challenge. Asking is welcome and never counts against anyone.
