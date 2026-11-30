# 0001 - Config-driven admin actions with server limits

Status: Accepted (2026-11-26). Amended the same day after code review, before release: claim letters block on any
live letter (was submitted only), SLB's only target is 4, and label lookups fall back to defaults.

## Context

SLB has no State review: a ULB's submit goes straight to 8 (Approved by State). ULBs asked for a way back after a
mistake, so the Portal Admin needed a "Return to ULB" action, with the ULB seeing "Returned" and every action audited.
The program wanted it config-driven (`formjsons`) so other forms could follow without deploys. Config here is edited
through Compass imports, which skip the API's DTO validation, and claim letters freeze on form statuses: a wrong
From/To in config could pull a form out of an approved claim letter.

## Decision

- **Named actions, not a status picker.** Config lists actions (`RETURN_TO_ULB`), each with one fixed `toStatus`.
  The server knows only the types in `ADMIN_FORM_ACTION_TYPES`; a new type needs code.
- **Adapters set hard limits.** Each form's adapter declares allowed From/To per action type. SLB allows only
  8 -> 4: 5/7 are in MoHUA's hands and 12 is an exemption, and 4 is the only status with a remark, banner and bell
  for the ULB (2 would be a silent return). Config outside the limits is dropped when read.
- **Config is validated on every read** (`parseActions` / `parseStatusLabels`), inactive entries included so a broken
  one shows up before it is switched on. API saves run the same shape check; the per-form limits are only known to
  the adapters, so they apply when read. Missing config = no actions.
- **Labels are display only.** `getStatusLabels` falls back to the default labels if the formjson lookup fails, so a
  Redis or Mongo error never fails a status read. `getActions` stays strict: no action runs on unknown config.
- **Status 4 is reused, shown as "Returned".** Every existing rule already treats 4 correctly (ULB can edit and
  resubmit, claim letters treat it as ineligible, MoHUA counts it as not submitted). A new number would have to be
  taught to all of them. Who acted is on `adminDecision` and in the log. SLB keeps 4 through draft saves until the
  ULB resubmits (back to 8), like DUR.
- **Logs record the real From.** The status is re-read inside the transaction and the write is filtered on it, so the
  log's `fromStatus` is what actually changed; each admin row also stores the action and `configSnapshot`, so it keeps
  its meaning after a config edit.
- **Claim letters.** Blocked while the ULB is in any live claim letter, draft included (it has a row in
  `xvifc_claim_letter_ulb_locks`; abandon releases them). The first version allowed drafts and relied on the letter
  submit's eligibility re-check, but that re-check runs before submit's transaction, so a return landing in between
  left a submitted letter with the SLB at 4 and the SO's approve failing. Either way the ULB has to leave the letter,
  so the admin now asks the State to remove it (or discard the draft) first; the block message says so.
  `touchClaimUndoGuard` serialises the action with claim-letter lock inserts for the State + year, so a letter can't
  take the ULB between the lock check and the write. This matches PMU undo, which also blocks on any lock.
- **Concurrency.** A write conflict with a ULB submit landing at the same moment is a 409 on both sides, not a 500.

## Consumers

`admin-form-actions.service.ts`, `common/admin-workflow/*`, `ulb/slb/services/slb-admin-action.adapter.ts`,
`ulb/slb/slb.service.ts` (labels, `saveDraft` keeping 4, submit log), the claim-letter form-status writer (SLB's SO
moves now land in `xvifc_slb_form_logs` with their From status and SLB's configured labels), and every SLB status
label reader.

## Consequences

- A second form costs an adapter plus config, not more config vocabulary.
- Status 4 means "returned" for SLB whoever returned it; read `adminDecision` / the log for the actor.
- `claimEligibility.approval/rejection` in the same documents are still declared but unread; do not copy that
  pattern - every `adminWorkflow` field is read and covered by tests.
