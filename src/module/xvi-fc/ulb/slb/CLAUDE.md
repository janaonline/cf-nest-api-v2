# Service Level Benchmarks (SLB, formId 32)

ULB form with no State review. Scope of this file: the status flow and audit trail; the exemption-stub mechanics
(`materializeExemptionStubIfNeeded` / `revalidateExemptionStubIfNeeded`) are documented in
`common/services/CLAUDE.md`, where SLB is the reference implementation.

## Status flow

- Draft saves set 2 (In Progress). A submit goes straight to 8 (Approved by State, "deemed approved"); the State only
  views SLB (`state/ulb-submissions`, read-only `getForm`).
- The Portal Admin can return a submitted SLB to the ULB (8 -> 4, shown "Returned") through
  `admin/form-actions` using `services/slb-admin-action.adapter.ts`, unless the ULB is in a claim letter (draft or
  submitted; looked up through `common/services/ulb-claim-lock.service.ts`) or the State's request to exempt it from
  SLB (formId 32) is pending or approved by MoHUA. One ULB at a time, ticked ULBs, or every eligible ULB of a State
  (admin/form-actions ADR 0002). Its remark is `adminDecision.note`, returned to the ULB as `returnInfo` only while the
  status is 4. `adminDecision` itself (admin IP, user agent, requester) never leaves the server: `getForm` builds its
  response field by field, and `saveDraft` / `finalSubmit` strip it. See admin/form-actions ADR 0001. A form with no
  `state` (saved before the field, not yet backfilled) borrows its ULB's for the claim guard and the lock check; only a
  ULB with no State is refused.
- `saveDraft` keeps 4 until the ULB resubmits (like DUR), and both `saveDraft` and `finalSubmit` write pinned on the
  status they read, so a save can't undo a submit or return that landed in between.
- A resubmit goes back to 8. Claim letters then move it to 5 (SO approve) or 16 (SO return).
- The Portal Admin only views the form: like MoHUA / DoE / PMU, its `getForm` never creates or deletes an exemption
  stub. So an exempt ULB with no stub yet shows Not Started on the admin's detail page (the list, which checks the
  exemption live, says Exempted) until the ULB or State opens the form.
- Status labels come from `formjsons.adminWorkflow.statusLabels` (`AdminWorkflowConfigService`), never hardcoded here.

## Audit trail (`xvifc_slb_form_logs`)

Read by the Portal Admin only. Logged: ULB submits (`finalSubmit`, same transaction as the status write), admin
actions (the adapter) and the SO's claim-letter moves (claim-letter form-status writer). Every row stores From and To
with their labels as shown at the time. Draft saves are never logged, including the first one (Not Started to In
Progress).
SUBMITTED and RETURNED (admin) rows also keep the form's values in `data`, because each save overwrites the form's
own `data`: what was submitted, and what stood at the return (the only copy for an SLB submitted before the log).
The SO's moves don't change the values, so their rows have none. No API returns `data` yet (the timeline skips it).
SLBs submitted before the log existed (2026-11) have no SUBMITTED row, so their history starts at the first return.
Rows written by one bulk return share a `batchId` (also on `adminDecision`); a single return has none.
`finalSubmit` runs in a transaction, so it needs a replica set (a standalone local mongod fails on submit).

## ULB-wise list (`services/slb-submissions-list.service.ts`)

Backs the State's ULB Submissions page and the Portal Admin's (through the adapter). `listForStatuses` reuses the same
ULB scope for the admin's State-wide bulk preview, so its count matches the State's tile. `listUlbSlbForms` only checks
access and resolves the State scope. Each ULB's status is its non-stub document's status, else 12 if exempt, else 1, so
every status except 1 and 12 exists only as a document. That gives two ways to page:
- **Documents first**: sorted by last update and only document statuses selected (the admin's default, Approved by
  State). It pages `xvifc_slb_forms` on the `{ year, currentFormStatus, updatedAt, _id }` index, then reads just that
  page's ULBs. `_id` breaks ties between forms with the same `updatedAt`, so it must stay in the index: without it
  MongoDB sorts every matching form in memory to return one page.
- **ULBs first**: Not Started, Exempted, no status, or a name / status sort (the State page). An indexed `$lookup` on
  `ulb` that returns only this year's non-stub document with 2 fields, projected before the sort.

The ULBs in scope are active, of an eligible type (no Cantonment Boards) and not in a UT: UTs and Cantonment Boards are
not part of the XVI-FC grants, so neither page lists them (a UT `stateId` matches nothing).
Tile counts never use the join: one `$group` on the documents, restricted to ULBs in scope, plus a ULB count. Across all
States that is `$nin` of the inactive / ineligible / UT ULBs; with a State or a search it is `$in` of the in-scope ULBs.
Documents are never matched by their own `state`: forms saved before that field have none until the State backfill
(`migrate:xvifc-slb-state`) runs, which once made every State's tiles read 0 (2026-12-07). Exempt ULBs without a
document count as 12, and the remainder as 1 (clamped at 0). Only ULBs with a start year (or a materialised entry naming
SLB) are read for the exemption check. Rows carry the ULB's `stateId` (from the ULB) for the admin's State column.
The State's discretionary SLB requests (Request Exemption, formId 32) are overlaid per row as `exemptionStatus`, and
counted in `exemptionCounts` instead of their real-status tile (one query for the requests, one for those ULBs' real
statuses). Documents-first paging is used only without an exemption filter, and leaves out pending / approved ULBs,
whose row shows the exemption instead. While a request is pending or approved, `saveDraft` / `finalSubmit` refuse
with 409 and `getForm` turns `canEdit` / `canFinalSubmit` off.

No ADRs in this folder; the return design lives in admin/form-actions ADR 0001.
