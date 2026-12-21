# 0011 - ULB form waiting statuses from config

## Status

Accepted (2026-12-15). Amends ADR 0007's "ULB forms move from 8".

## Context

The SO's approve and return moved a letter's ULB forms from a hardcoded 8. With PMU review (pmu/ulb-forms ADR 0001),
a form in a new letter waits at 15. A letter submitted before the switch still holds forms at 8. SLB keeps 8 until it
gets the same review.

## Decision

For each ULB form, `ClaimLetterFormStatusService` computes the statuses a form may wait at:

- the form's enabled gate (`claimEligibility.acceptedFormStatuses`) minus 5, 7 and 12;
- plus every status frozen on the letter for that form (`statusAtEvaluation`), also minus 5, 7 and 12: a form frozen
  at 5 was already claimed, so the guard accepts it but nothing moves or reopens it.

A form with no gate falls back to its target's `fromStatus` (8). The rule lives in `common/utils/claim-gate.util.ts`.

The move to 5 and the SO return to 16 filter on this set; the evidence guard accepts it plus 5 and 7. The State forms
are unchanged (they wait at 15).

## Consequences

- Switching a form's gate is enough. AA, PFMS and DUR wait at [15]; a letter that froze 8 still moves. SLB waits
  at [8] until its gate changes.
- The State's ULB picker and MoHUA's ULB Eligibility page describe a failed form at 8 as waiting for MoHUA (State)
  or PMU (MoHUA), and a form at 14 as returned.
