# Service Level Benchmarks (SLB, formId 32)

ULB form with no State review. Scope of this file: the status flow and audit trail; the exemption-stub mechanics
(`materializeExemptionStubIfNeeded` / `revalidateExemptionStubIfNeeded`) are documented in
`common/services/CLAUDE.md`, where SLB is the reference implementation.

## Status flow

- Draft saves set 2 (In Progress). A submit goes straight to 8 (Approved by State, "deemed approved"); the State only
  views SLB (`state/ulb-submissions`, read-only `getForm`).
- The Portal Admin can return a submitted SLB to the ULB (8 -> 4, shown "Returned") through
  `admin/form-actions` using `services/slb-admin-action.adapter.ts`, unless the ULB is in a claim letter (draft or
  submitted; looked up through `common/services/ulb-claim-lock.service.ts`). Its remark is `adminDecision.note`, returned to the ULB as `returnInfo` only while the status is 4.
  `adminDecision` itself (admin IP, user agent, requester) never leaves the server: `getForm` builds its response field
  by field, and `saveDraft` / `finalSubmit` strip it. See admin/form-actions ADR 0001.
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
`finalSubmit` runs in a transaction, so it needs a replica set (a standalone local mongod fails on submit).

## ULB-wise list (`services/slb-submissions-list.service.ts`)

Backs the State's ULB Submissions page and the Portal Admin's (through the adapter). `listUlbSlbForms` only checks
access and resolves the State scope. Each ULB's status is its non-stub document's status, else 12 if exempt, else 1, so
every status except 1 and 12 exists only as a document. That gives two ways to page:
- **Documents first**: sorted by last update and only document statuses selected (the admin's default, Approved by
  State). It pages `xvifc_slb_forms` on the `{ year, currentFormStatus, updatedAt, _id }` index, then reads just that
  page's ULBs. `_id` breaks ties between forms with the same `updatedAt`, so it must stay in the index: without it
  MongoDB sorts every matching form in memory to return one page.
- **ULBs first**: Not Started, Exempted, no status, or a name / status sort (the State page). An indexed `$lookup` on
  `ulb` that returns only this year's non-stub document with 2 fields, projected before the sort.

Tile counts never use the join: one `$group` on the documents, restricted to ULBs in scope by `$nin` of the
inactive / ineligible ULBs (or `$in` of the search matches), plus a ULB count. Exempt ULBs without a document count as
12, and the remainder as 1 (clamped at 0). The `$nin` path filters documents by their own `state`, which the SLB `state`
backfill keeps equal to the ULB's. Only ULBs with a start year (or a materialised entry naming SLB) are read for the
exemption check.

No ADRs in this folder; the return design lives in admin/form-actions ADR 0001.
