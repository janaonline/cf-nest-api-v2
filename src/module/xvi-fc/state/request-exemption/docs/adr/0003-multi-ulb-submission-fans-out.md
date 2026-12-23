# 0003 - A multi-ULB submission fans out to one document per ULB

## Status

Accepted (2026-12-19)

## Context

States asked to request the same exemption for several ULBs at once instead of filing the same reasons,
details and PDF once per ULB. Everything that reads these requests is keyed by one ULB: the per-ULB
document and its partial unique index (ADR 0001), the ULB pages' banners and write locks, the State's ULB
Submissions overlay, the claim-letter evaluator, and MoHUA's approve / reject, which decides one ULB's
reason at a time.

## Decision

**Fan out, don't change the shape.** `data.ulb` accepts one id (the old single-select payload) or a list
of up to `MAX_ULBS_PER_REQUEST` (50). `finalSubmit` writes one document per ULB, exactly as a single-ULB
submission does, so no reader changes and MoHUA can still decide each ULB differently. A list holding all
the ULBs in one document was rejected: every reader above would have needed rework.

**All or nothing.** Every check (ULB eligibility, an open request for the same reason, the target form or
row still having something to exempt) runs for every ULB before anything is written. If any ULB + reason
is blocked, nothing is saved and one 409 names each blocked ULB with its reason. A single-ULB submission
keeps its original message. The writes then run in one transaction (sequentially: operations sharing a
session must not run in parallel), so a write conflict on any ULB rolls back all of them. Filing the valid
ULBs and skipping the rest was rejected: a half-filed batch is easy to miss in a long response.

**`batchId`.** Each submission gets a new ObjectId, stored on every entry it wrote and on its SUBMITTED log
rows, and returned per row by `list()`. It only links the rows; nothing decides or locks by it. Entries
filed before it existed have `null`.

## Consumers

- `RequestExemptionService.finalSubmit` / `assertUlbsEligible` / `assertEveryTargetCanFile` / `assertUlbCanFile`.
- The UI's multi-select autocomplete (`formjsons` 34's `ulb` field: `multiple: true`, `maxItems: 50`).
- `RequestExemptionMohuaService` is unaffected: it decides one entry on one document, and leaves `batchId`
  as it is.

## Consequences

- One submission is at most 50 ULBs x the offered reasons in one transaction; raising the cap makes the
  transaction and the 409 message longer.
- The checks read each form once for all selected ULBs (`loadUlbFilingContext`, about ten queries whatever the
  count), then check each ULB in memory. They are re-checked at MoHUA's decision anyway (ADR 0002), so the gap
  between check and write is not widened in any way that matters.
- Two filings that touch the same ULB at once: the loser gets a 409 (duplicate key on create, transaction write
  conflict on update), and the whole batch rolls back.
- An inactive or excluded ULB of the State in the list is a 409 naming it; only a ULB of another State is a 403.
- A future "decide the whole batch" action would group by `batchId`, but each entry would still be
  decided on its own document.
