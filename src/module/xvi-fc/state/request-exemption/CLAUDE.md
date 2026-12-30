# Request Exemption

State-facing feature: lets a State ask MoHUA to exempt a ULB (or, for a small set of reasons, the whole
state) from a specific eligibility requirement, scoped by `(state, year, ulb | null)`. Two branches share
one document/collection — per-ULB (`exemptionFor: 'ULB'`: Elected Body 23, Audited AFS 30, Provisional AFS 31,
DUR 36, FC Unspent balance 25, SLB 32, PFMS bank account 33)
and whole-state (`exemptionFor: 'STATE'`, e.g. SFC Status). There is no draft step: `finalSubmit` is the
only write path, and every submission is final-submitted straight to `UNDER_REVIEW_BY_MOHUA`. One per-ULB
submission may name up to 50 ULBs (`MAX_ULBS_PER_REQUEST`); each gets its own document, all or nothing, and
the entries share a `batchId` (ADR 0003).

## Before changing anything here, read the relevant ADR

- [docs/adr/0001-document-shape-and-write-concurrency.md](docs/adr/0001-document-shape-and-write-concurrency.md)
  — why one collection holds two document shapes, the wholesale-replace-not-edit per-`formId` write
  semantics, and the write-concurrency mechanics both this module's writer and MoHUA's decide-time writer
  depend on.
- [docs/adr/0002-eligibility-gating-and-race-window.md](docs/adr/0002-eligibility-gating-and-race-window.md)
  — the fail-fast-at-filing / re-verify-at-decision eligibility pattern, why each target form's check is
  shaped differently, the 409-vs-403 convention, and the SFC `finalSubmit` race window this module's
  checks depend on staying closed.
- [docs/adr/0003-multi-ulb-submission-fans-out.md](docs/adr/0003-multi-ulb-submission-fans-out.md)
  — why several ULBs in one submission become one document each, the all-or-nothing check, and `batchId`.

## Layout

- `request-exemption.service.ts` — all of the feature's logic: `getForm`, `getReasonOptions`,
  `finalSubmit`, `list`, plus the private eligibility/validation helpers. Read this file first.
- `request-exemption.controller.ts` — 4 thin REST endpoints under `xvi-fc/state/request-exemption`,
  guarded by `RECOMMEND_EXEMPTIONS` (write, and the "start new request" form) or `VIEW_STATE_FORMS`
  (list, reason-options).
- `request-exemption.module.ts` — wiring; registers the Mongoose models `finalSubmit`'s eligibility
  checks read across (own collection + form log, Annual Accounts, SFC Status, Elected Body form/row, DUR,
  SLB, Bank Account, FC Unspent rows).
- `request-exemption.types.ts` — response-shape interfaces only, no logic.
- `constants/request-exemption.constants.ts` — `MAX_ULBS_PER_REQUEST`, shared by the DTO's `@ArrayMaxSize` and
  `validateAndSanitize`.
- `dto/save-request-exemption.dto.ts` — `SaveRequestExemptionDto`/`RequestExemptionDataDto`, the
  submitted payload shape (handles frontend string/`''`-vs-`undefined` quirks via `class-transformer`).
- `dto/get-request-exemption-list-query.dto.ts` — `list()`'s query params (page/limit/search/reasonForExemption/status).
- `helpers/request-exemption-form-json.helpers.ts` — 2 pure functions: filter fields by type, validate
  raw `formjsons.data` structure.
- `services/form-json/request-exemption-form-json.service.ts` — Redis-backed loader (via the shared
  `FormJsonService`) for this form's field config and, from it, per-year reason `{id, label}` options.

## Reason options are sourced live from `formjsons`, not hardcoded

Every reason-formId allow-list, label, and filter option in this module — submission validation, the
"Exemption Status" list's filter dropdown and row labels, conflict/ineligibility messages — comes from
`RequestExemptionFormJsonConfigService.loadReasonOptions`, which reads formId 34's `formjsons` document
live (`REASON_FIELD_KEY_ULB`/`REASON_FIELD_KEY_STATE`). A year-over-year change to which reasons are
offered needs only a `formjsons` data edit, never a code change. `REASON_FIELD_KEY_STATE` is loaded with
`required: false` (missing field returns `[]` instead of throwing) so the backend can deploy before that
field exists in `formjsons`/the frontend; `REASON_FIELD_KEY_ULB` keeps `required: true` since it has
always existed and its absence is a real config error.

## What each per-ULB reason checks

Filing (`assertUlbCanFile`) and MoHUA's decision (`assertSectionStillEligible`) both refuse with 409 when
there is nothing left to exempt. Filing reads each form once for all selected ULBs (`loadUlbFilingContext`), then
checks each ULB in memory; DUR / SLB / PFMS are read through `common/utils/ulb-target-form-status.util.ts`, the same
lookup MoHUA's check uses:

- 30/31 (AFS), 36 (DUR), 32 (SLB): the {ulb, year} document's status is past `ULB_EDITABLE_STATUS_IDS`. A status of
  12 (exempt as a new ULB) is named as such in the message.
- 33 (PFMS): the same rule, but its one document is found by `{ulb}` alone (`ONCE_EVER`). The exemption itself is
  still per year.
- 23 (Elected Body) and 25 (FC Unspent balance): the ULB's active row already counts as eligible, per the formjson's
  `claimEligibility.evaluator.config` (`rowEligibleValues`, and `defaultWhenNoRow` when there is no row - for 25 that
  means no unspent balance). The State's own row edits are not blocked by a request.

## exemptionFor branching: ULB vs STATE

`RequestExemptionService.validateAndSanitize` validates the `'ULB'` and `'STATE'` branches of
`RequestExemptionDataDto` separately, not as a union: the `'ULB'` branch requires `ulb` and validates
`reasonForExemption` against that year's per-ULB reason ids; the `'STATE'` branch forces `ulb` to `null`
regardless of what the client sent (a stray value is silently discarded, not a validation error) and
validates `reasonForExemptionState` against that year's whole-state reason ids instead. This per-branch
validation is load-bearing, not cosmetic — it's what guarantees a whole-state (`ulb: null`) document can
never carry a per-ULB-only `formId` (30/31), which is exactly what lets `finalSubmit` skip the per-ULB
eligibility check entirely on the STATE branch without re-deriving that guarantee anywhere else.

`exemptionFor` itself is optional on the DTO, defaulting to `'ULB'` in the service when absent, so the
backend can deploy ahead of `formjsons`/the frontend sending the field at all.

## list() filters and paginates in memory

`list()` fetches every document for `{state, year}` in one `.find()`, flattens each document's `data[]`
into one row per `(document, entry)` pair, then applies `reasonForExemption`/`status`/`search` filters and
pagination in plain JS rather than a Mongo aggregation. This is deliberate: the candidate set is already
bounded by how many distinct ULBs have ever filed a request for that state+year (plus at most one
whole-state document), each holding at most one entry per that year's offered reasons — nowhere near
large enough for an `$unwind` aggregation to be worth the complexity.

## Invariants worth knowing before you change adjacent code

- Only 3 statuses are ever reachable for any entry: `UNDER_REVIEW_BY_MOHUA`, `RETURNED_BY_MOHUA`,
  `SUBMISSION_ACKNOWLEDGED_BY_MOHUA` — no draft, no STATE-review leg (enforced by
  `REQUEST_EXEMPTION_STATUS_FILTER_VALUES` in the list query DTO and the schema's own entry doc-comment).
- `STATE_FORM_IDS_WITH_REAL_PROGRESS_CHECK` and `AFS_SECTION_TYPE_BY_FORM_ID`
  (`request-exemption.service.ts`) are deliberately small, unshared local copies — mirrored
  independently in `AnnualAccountsService`'s `SECTION_FORM_IDS` (inverse direction) and
  `RequestExemptionMohuaService`'s own `AFS_SECTION_TYPE_BY_FORM_ID` — matching this codebase's existing
  convention for small structural formId lookup tables rather than a shared cross-module export. Extend
  all relevant copies the day a new formId needs a real-progress check.
- Every exemption-block response is a `ConflictException` (409), never `ForbiddenException` (403) — see
  ADR 0002. A concurrent filing for the same ULB (duplicate key or transaction write conflict) is a 409 too.
- `finalSubmit`'s ULB branch checks every named ULB against `UlbEligibilityService.getEligibleUlbFilter(dto.stateId,
  'XVIFC')` (one `ulbModel.countDocuments` over the list; any miss rejects the whole submission) right after
  `validateAndSanitize` resolves them, before any document is read or written and before any
  target-form-progress check — defense-in-depth against a crafted request bypassing the dropdown's own
  (separately eligibility-filtered, state-scoped) options. On a miss (`assertUlbsEligible`): a ULB of another
  state, or an unknown id, is a genuine access violation and gets the shared `ForbiddenException` (403); a ULB of
  this state that is inactive or excluded (e.g. a Cantonment Board) gets a 409 naming it, since a real user can
  reach that (the ULB changed after the page loaded) and the UI logs the user out on any 403.

## Known gaps

- The form-log collection (`xvifc_eligibility_exemption_form_logs`) only ever writes an entry on
  `SUBMITTED` today — there's no `APPROVED`/`RETURNED` log row and no "get logs" read endpoint yet.
  Logging from day one is deliberate so adding those later needs no backfill.
- The `{'data.currentFormStatus': 1}` index on the main collection is forward-looking for a MoHUA review
  queue that doesn't exist yet.
- Elected Body (23) and FC Unspent (25) count a row as "already eligible" by its value alone, while the claim
  evaluator also needs the row's review status in `rowAcceptedFormStatuses`. So a row with an eligible value that
  PMU has not accepted (13) or returned (14) blocks the claim, yet the State can't request an exemption for it.
  Changing this changes Elected Body's existing gate too, so it waits for a product decision (found in the
  2026-12-22 pre-PR review).

## Dependencies

**Inbound** (what this module reads from elsewhere):

- Elected Body's live `claimEligibility.evaluator.config.rowEligibleValues` (via `FormJsonService`,
  formId 23) — drives the Elected Body check in `assertUlbCanFile`. A row whose term has ended (formjson 23
  `rowExpiry`, state/claim-letter ADR 0012) counts as not eligible, so an exemption can be filed for it.
- `XviFcAnnualAccount` (Audited/Provisional AFS section status) and `XviFcSfcStatus` (SFC Status) —
  drive the "real progress" checks in `assertUlbCanFile`/`assertTargetStateFormsEligible`.
- `ExemptionResolverService.resolveBulk` (`common/services/`) with the ULBs' `yearAccess` and the `Year` label —
  refuses a reason a new ULB is automatically exempt from, even before its exempt form record exists.
- `UlbEligibilityService` (`module/ulb-eligibility/`) — the state-scoped eligibility guard on the
  named `ulb` in `finalSubmit`. The ULB dropdown itself is meant to be sourced from the shared,
  eligibility-filtered `XviFcUlbOptionsService` (`common/xvi-fc-ulb-options.controller.ts`,
  `GET xvi-fc/ulb-options?stateId=...&yearId=...`) rather than this module having any ULB-listing
  logic of its own. Formid 34's `ulb` field is pointed at it (`resultsPath: "data"`,
  `valueKey: "ulbId"`) in `xvifc-payload-28102026.json`; the frontend page merges `stateId`/`yearId`
  into `remoteSearch.extraParams` at render time, since `formjsons` config is static. Until that
  payload is pushed to an environment, its live `formjsons` still points at the unfiltered
  `master/ulb`, and the `finalSubmit` guard above is the only enforcement there.

**Outbound** (what depends on this module's state from outside):

- `SfcStatusService` (`state/sfc-status/`) — blocks `finalSubmit` on a Pending/Approved SFC exemption
  (`assertNotBlockedByExemption`) and overrides `getForm`'s `canEdit`/`canFinalSubmit` to `false` while
  one is live.
- `AnnualAccountsService` (`ulb/annual_accounts/`) — same pattern for `canUpload`
  (`assertNotBlockedByPendingExemption`, `getProcessingStatus`).
- `DurService`, `SlbService`, `BankAccountService` (`ulb/dur`, `ulb/slb`, `ulb/bank-account`) — block their ULB
  writes with 409 while the request is pending or approved (`ExemptionResolverService.assertNoLiveDiscretionary`),
  return `exemptionStatus`/`exemptionMohuaRemarks` on their GET for the banner (even before a form exists), and
  overlay the request on the State's ULB list (`exemptionStatus` per row, `exemptionCounts`). The SLB admin
  "Return to ULB" is blocked the same way.
- FC Unspent balance (25) has no ULB page: only the claim evaluator reads its requests.
- `RequestExemptionMohuaService` (`mohua/request-exemption/`) — the decide-time (approve/reject)
  counterpart; re-verifies eligibility and writes the same document shape this module's writer does.

See [docs/adr/0002-eligibility-gating-and-race-window.md](docs/adr/0002-eligibility-gating-and-race-window.md)
for how these outbound dependents stay correct as state and time both move.
