# 0001 - PMU review of ULB forms

## Status

Accepted (2026-12-15). Plan: `docs/pmu-ulb-forms-review-plan.md` (D1-D20).

## Context

Until now a ULB form approved by the State (8) went straight into a claim letter. The program needs PMU to check
each form first. That check is mandatory for new claims and for forms already at 8.

## Decision

**Statuses.** PMU approve 8 -> 15. PMU return 8 -> 14, back to the ULB, which resubmits to the State (3). PMU undo
15 or 14 -> 8. The SO then moves 15 -> 5 or returns it to 16. The State undoes only at 8; once PMU has acted, PMU must
undo first.

**Why 15 and not 5.** 5 already means "in a letter the SO approved". 15 is "PMU approved, waiting for a letter", the
same meaning it has on the State forms.

**Masking (D4).** ULB and State users see 15 as "Under Review by MoHUA" and 14 as "Returned by MoHUA". Log rows show
PMU as MoHUA, with no role or name. PMU, MoHUA, DoE and admin see the real names.

**Claim locks.** Approve is allowed even while the ULB is in a draft letter, since it only helps the draft. Return is
refused while the ULB is in a submitted letter. Undo is refused while the ULB is in any letter.

**Gate switch (D16).** PMU actions on a form are refused with 409 until that form's claim gate
(`claimEligibility.acceptedFormStatuses`) includes 15. `GET forms/:yearId` lists only the switched-on forms. The
rollout sets the gate for 30/31/33/36 to [15,5,7], so from then on a claim letter can't take a form at 8.

**No migration (D8).** The forms already at 8 wait for PMU. Bulk approve (ticked rows, or "select all matching",
capped at 5,000 a request) is how PMU clears them. Returns are one at a time, with a remark. On AFS/PFS the return
picks the required documents to re-open.

**Email.** A return emails the ULB only (`ulb-form-returned-by-mohua`), after commit.

## Consequences

- Rolling back the gate means [8,15,5,7], not [5,7,8], so forms already at 15 stay claimable.
- UP's forms at 5 are untouched; 5 and 7 can't be undone.
