# Agent instructions

## About this repository

This is a take-home challenge: build a small loan-disbursement platform against two mock partner
APIs. `README.md` is the complete brief, including the platform contract. The partner guides are in
`docs/providers/` (`northbank.md`, `pingly.md`, with OpenAPI files in `docs/providers/openapi/`).

- `providers/` is the code of the mock partners. Do not edit it. Treat the partners as third parties.
- Everything else, including this file, is the candidate's to shape.

## Project conventions

_Yours to extend: language, layout, test and lint commands, naming, anything you want your agent to
follow. Changing this section is encouraged._

## Challenge record (part of the challenge, do not remove)

This section stays in the file, unchanged, for the whole project. The person you work with hands in
the record of how they worked with AI together with the code.

- Keep a file named `AI_LOG.md` at the repository root. Create it if it does not exist.
- After each meaningful instruction from the person (not from another agent), append one short entry
  to it. Never rewrite or delete earlier entries.
- Each entry has: the time (UTC), what the person asked in their own words, what you did, and what was
  rejected or corrected, and why. Write "nothing" for the last item when nothing was.
- Write what happened, not what would look good.

Example entry:

```
### 2026-01-15T10:32Z
Asked: "make the webhook handler idempotent"
Did: stored each event id before processing and skipped ids already seen
Rejected/corrected: first version kept ids in memory; the person asked for storage that survives a restart
```
