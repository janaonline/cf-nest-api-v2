# 0001 - ULB form workflow engine

## Status

Accepted (2026-12-15). Amended 2026-12-19 after code review: conflicts are retried (S2), once-ever forms take every
cycle year's guard (S3), and bulk approve counts forms with no State approval date and checks each record's year (S1).

## Context

PMU now reviews ULB forms (pmu/ulb-forms ADR 0001), and SLB may later get State review like the other forms. Writing
approve, return and undo again for each form would repeat the same race handling four, then five, times.

## Decision

**One engine, one adapter per form.** `UlbFormWorkflowService` runs the actions in `ULB_FORM_ACTIONS`. Each form
supplies a `UlbFormWorkflowAdapter`: its model, status field, year filter, lock year, log writer, State-undo fields
and pickable documents. The adapters today are AFS (30), PFS (31), PFMS (33) and DUR (36). Adding a form means
writing an adapter and registering it under `ULB_FORM_WORKFLOW_ADAPTERS`; no new action code.

**Used now** for every PMU action and for the State undo of AFS, PFS, PFMS and DUR. State approve and return keep
their own code, which only gained status pinning. `stateApprove` and `stateReturn` are in the table, ready for SLB.

**Safety rules**, in `run()`:

- S1: every write is pinned on the status it read. A write that matches nothing is a 409, never a 403 (a 403 logs
  the user out). PMU's approve and return are also pinned on the State approval time the page showed
  (`expectedStateDecidedAt`), since an undo, a new file and a fresh State approval bring the form back to the same 8.
  Bulk approve skips forms the State approved after the list loaded (`listedAt`). Every approval writes a date, so a
  form at 8 without one (moved there by a data fix) counts as listed. Bulk also skips once-ever records from a year
  whose PMU review is off, as a single approve refuses them.
- S2: one transaction per action: re-read, guards, write and log rows. A write conflict or a busy guard
  (`ClaimGuardBusyException`) re-runs the whole transaction, up to 5 tries with a growing random wait, then 409. Other
  409s (refusals, status pins) are final; the pins are also what make a re-run safe.
- S3: actions with a lock rule touch `touchClaimUndoGuard(state, year)` first, then look up the ULB's claim letters
  (`UlbClaimLockService`). Rules: `NONE`, `SUBMITTED` (a submitted letter blocks) or `ANY` (a draft also blocks).
  A once-ever form (PFMS) counts in every year, so it also touches the guard of every active cycle year and of any
  year whose letters already hold the ULB, and clears those years' MoHUA eligibility caches (bulk approve clears them
  too). Otherwise a first letter in another year, with no lock yet, could take the ULB while PMU undoes its PFMS.
- S5: cache clears only after commit. The caller sends emails after `run()` returns. Bulk approve clears the cache
  for the chunks already committed even when a later chunk fails; an unexpected error stops the run and counts the
  rest as failed.
- S6: a PMU return keeps the picked documents' earlier decisions (`pmuDecision.previousDocDecisions`) and a snapshot
  of every file on the form (`uploadsAtReturn`); undo puts the decisions back. An undo at 14 also pins `updatedAt`
  and is refused once the files differ from the snapshot in any way (added, removed or replaced), since undo would
  otherwise mark a missing or unreviewed file approved.
- S7: decisions the engine writes carry their `stage` (`STATE`/`PMU`); readers mask by stage, falling back to the
  decider's role for older decisions, and keep names only for PMU, MoHUA, DoE and admin readers. Only PMU users run
  PMU actions on ULB forms.
- Refusals a stale page can hit (the form moved since it loaded) are 409, never 403: the State's and MoHUA's decide
  and the State's undo, and the ULB's upload, remove and submit checks on AFS/PFS and DUR. AFS/PFS document decisions
  are pinned on the section still being at 3, and AFS/PFS and DUR submits on the files they checked.

`refusal()` gives the same answers without writing anything, so the review page shows why a button is off.

**Bulk approve** (`runBulkPmuApprove`) processes chunks of 200. Each chunk is one transaction: find the ids still at
8, `updateMany` with the same filter, then write one log row per document with a shared `batchId`. A conflict
retries the chunk once, then counts it as failed.

## Consequences

- SLB later: an adapter (no documents, like PFMS) and config. See the plan's "SLB later".
- Undo always writes two log rows (to 10, then to the target status), as the State undo already did.
