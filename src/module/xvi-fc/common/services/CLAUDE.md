# Dynamic Year Access

Scope: this file has two independent sections. "Dynamic Year Access" (below) covers
`YearAccessService`, `Ulb.startYear`/`Ulb.yearAccess`, and the three other services in this folder
that consume them (`ExpectedUlbSetService`, `ClaimEligibilityEvaluatorService`,
`ExemptionResolverService`). "PMU Review shared mechanics" (near the end of this file) covers
`StateFormPmuReviewHelper`/`PmuRowReviewHelper` and the PMU-specific reviewer-access/permissions
utils. `file-info-normalizer.service.ts`, `file-url-normalizer.service.ts`,
`form-question-hydrator.service.ts`, and `xvifc-form-actors.service.ts` are unrelated utilities that
happen to sit in the same directory and aren't covered by either section.

Replaces the old module's hardcoded `Ulb.access_20xx` boolean fields (six fixed years, decoded by
string-matching the label, whole-year-only). Two admin-set facts on `Ulb`, both optional and
edit-anytime via `PATCH master/ulb/:id/year-access` (never a blocking approval gate), drive
everything else.

## Layout

- `year-access.service.ts` — the mechanism. `getEntry`/`peekEntry`/`isYearEnabled`/`isFormExempt`/
  `setSeedExemptions`.
- `expected-ulb-set.service.ts` — claim-letter's expected-ULB-set query; `startYear`, when set, is
  the cutoff instead of `dateOfConstitution`.
- `claim-eligibility-evaluator.service.ts` — the `EXEMPTED` eligibility bucket. Reads both
  mechanisms via `buildExemptionLookup`, but applies them at **different precedence** against a
  ULB/state's own real data: automatic keeps this file's Golden rule untouched (only ever applies
  when nothing real exists yet); discretionary always overrides real data, including an existing
  row/document, while the request is under MoHUA review or approved (`DISCRETIONARY_COUNTED_STATUSES`;
  a rejected one counts for nothing, see claim-letter ADR 0005) — this matters for a
  formId like Elected Body (23), whose filing/approval gate blocks on a different axis than
  SFC/AFS's: not "already started", but "already eligible" (see root `CLAUDE.md`'s xvi-fc/state
  bullet) — a ULB whose row already says "Not Constituted" (real, ineligible data) is deliberately
  still approvable, so a MoHUA-approved exemption for a ULB with real in-progress data is an
  expected, reachable case, not just a hypothetical. Separately, its FORM_STATUS query-building
  (`evaluateFormStatus`/`evaluateUlbBulkFormStatus`; the single-document query is
  `common/utils/claim-eligibility-source-query.util.ts`, shared with the claim letter's final PDF so
  both read the same document) only filters by the current design year when
  `claimEligibility.yearScope` is `'CURRENT_DESIGN_YEAR'` — skipped for `'SUBMISSION_PERIOD_SINGLETON'`
  sources (e.g. Bank Account, see its `ONCE_EVER` bullet below), since that source's one document
  isn't scoped to any particular design year.
- `exemption-resolver.service.ts` — the shared "is this (ulb, formId, year) exempt, and why"
  resolver every read-only display consumer (e.g. the SLB review table, `AnnualAccountsService`'s
  `listUlbSubmissions`/`resolveExemptionStatusForResponse`, `SfcStatusService`'s own
  `resolveExemptionStatusForResponse`) should call instead of re-deriving the doc-exists-or-no-doc-
  and-exempt check itself. Two independent sources, both read-only:
  `resolveBulk`/`resolveBulk` wraps `peekEntry` for the AUTOMATIC mechanism (this file's own
  subject); `resolveDiscretionary`/`resolveDiscretionaryBulk` reads `xvifc_eligibility_exemptions`
  directly for the discretionary STATE→MoHUA Request Exemption flow
  (`module/xvi-fc/state/request-exemption` / `module/xvi-fc/mohua/request-exemption`) — a
  genuinely separate mechanism (different collection, different actors, different lifecycle), not
  folded into `Ulb.yearAccess` itself; this service is just the one place both are read from. Never
  writes to either source. `resolveDiscretionary` also resolves the **whole-state** branch of that
  same collection (`ulb: null` documents, e.g. SFC Status's formId 22) via a `ulbId: null` overload
  that additionally requires `stateId` — unlike a real ULB id, `ulb: null` alone isn't unique to one
  state (every state's whole-state exemption doc for a given year shares it), so the query must be
  scoped by `state` too in that branch. `resolveDiscretionaryBulk` has no whole-state variant (no
  caller needs one yet — only ever called with real ULB ids).
  For the DUR / SLB / PFMS forms the same file also holds the shared pieces of the discretionary overlay:
  `resolveDiscretionaryForYear` (every per-ULB request for one formId + year in one query, for a list),
  `resolveDiscretionaryDisplay` (`exemptionStatus` PENDING / APPROVED / REJECTED + MoHUA's remark, for a GET),
  `assertNoLiveDiscretionary` (409 while a request is pending or approved, for a write; `anyYear` for PFMS, whose one
  `ONCE_EVER` record covers every year), and the list helpers
  `discretionaryOverlayExpr` / `statusOrExemptionMatch` / `splitOverlayCounts`. The overlay rule is Annual
  Accounts': pending and approved always show; rejected shows only while the real status is Not Started. The
  real `formStatus` is never changed; the list adds `exemptionStatus` per row and `exemptionCounts` beside
  `counts`, and filters with `?exemptionStatus=PENDING,APPROVED,REJECTED`.
- `../utils/design-year-label.util.ts` — `formatYearLabel`/`parseStartCalendarYear`, the
  `number ⇄ "YYYY-YY"` conversion every piece below relies on.
- `../constants/xvifc-cycle.constants.ts` — `isWithinXvifcCycle`, the fixed 2026-27…2030-31 award
  period bound, and `isXvifcYearOpen`, the year picker switch (below). Not part of Dynamic Year
  Access itself, but used by `XviFcService.getYears()` to scope the shared, multi-finance-commission
  `Year` collection down to the 16th FC cycle and to lock any year that isn't switched on. For a ULB
  caller, `getYears()` then tags each remaining year with `isEnabled` via a **direct, literal**
  read of `Ulb.yearAccess[year].yearEnabled` — it does not go through `YearAccessService` at all
  (no `getEntry`/`peekEntry`, no `computeEntry` fallback), so a year with no key in `yearAccess` at
  all comes back `isEnabled: false`, not "compute what it should be." This is a deliberate
  divergence from every other consumer in this file (which all read live/computed access via
  `peekEntry`) — by design, `getYears()` only trusts what's already been explicitly materialized.
  One exception: `ulb.startYear == null` is itself the documented "no restriction" fact (see Data
  model below), already sitting on the same `findById` read `getYears()` does — it isn't computed
  or fetched specially, so a missing `yearAccess` entry for an unrestricted ULB comes back
  `isEnabled: true`, not `false`. A ULB with a non-null `startYear` still gets `false` for any year
  with no entry, exactly as above — this exception only ever widens what's already known to be
  true from data already in hand, it never triggers a `YearAccessService` call.
  `isXvifcYearOpen` is then AND-ed on top for every caller (ULB and STATE/ADMIN alike): a hard
  override that can only turn a year off, never on. There is no date rule (the old calendar-year
  check opened 2027-28 on 1 Jan 2027). The `Year` record's `xvifcOpen` decides: `true` open, `false`
  locked, missing = only 2026-27 open. Nothing writes it; to open a year, in Compass:
  `db.years.updateOne({ year: "2027-28" }, { $set: { xvifcOpen: true } })`. `getYears()` is not
  cached, so the change shows on the next page load. Every other reader of `years` (this API and
  the old Node API) picks only `year` / `_id`, so the field doesn't show up in their responses.
- `src/master/form-json-config/` — the per-formId config this service reads
  (`isApplicableForExemption`, `exemptionGraceYears`, `submissionScope`). See its own CLAUDE.md.
- `src/schemas/ulb.schema.ts` — `startYear`, `yearAccess`, `registrationReason` (`UlbYearAccessEntry`
  is defined here too, next to the field it types).
- `src/master/ulb/ulb.service.ts` (`updateYearAccess`/`getYearAccess`) + `ulb.controller.ts` — the
  ADMIN write/read endpoints. Live outside this folder (they're ULB-CRUD, not xvi-fc), but they're
  the only caller of `setSeedExemptions`.

## Data model

```ts
// Ulb
startYear: number | null;            // starting calendar year of the ULB's first participating
                                      // design year. null = no restriction (sees every year,
                                      // matches the old fields' default-true behavior).
yearAccess: Record<string, {         // sparse, lazily materialized, keyed by design year label
  yearEnabled: boolean;
  yearId: ObjectId;
  disabledFormIds: number[];         // formId not listed here defaults to mandatory
}>;
registrationReason: string | null;   // NEW_CONSTITUTION | SPLIT | MERGER | EXISTING_ULB_ONBOARDING
                                      // — informational only, never read by any logic
```

Only the seed entry (`yearAccess[formatYearLabel(startYear)]`) is ever admin-edited directly. Every
other year is derived from it the first time a consumer needs it.

## How reads work

`getEntry(ulb, year)` returns `yearAccess[year.year]` directly if present — a plain property lookup,
no fallback condition. If absent, it computes the entry (see below), persists it, then returns it.
`isYearEnabled`/`isFormExempt` are thin wrappers over `getEntry`.

`peekEntry(ulb, year)` computes the same result but never writes — used by
`ClaimEligibilityEvaluatorService.buildExemptionLookup` when scoring hundreds of ULBs in one pass, so
a single eligibility check doesn't materialize hundreds of `yearAccess` entries as a side effect. The
normal per-ULB GET flow still uses `getEntry`, so the entry gets materialized (and cached in the doc)
the first real time a ULB visits that year.

## How writes work — lazy materialization

`setSeedExemptions(ulb, seedYear, disabledFormIds)` is the only path an admin write ever takes — it
sets `yearAccess[seedLabel] = { yearEnabled: true, yearId: seedYear._id, disabledFormIds }` and
nothing else. Called by `UlbService.updateYearAccess`, which resolves `seedYear` from `startYear`
and rejects the call if no matching `Year` document exists yet.

Every later year is computed by `computeEntry` the first time `getEntry` needs it, then written once
by `persistEntry`:
- `yearEnabled` = `startYear == null || year's starting calendar year >= startYear`.
- `disabledFormIds` = the seed entry's `disabledFormIds`, filtered to formIds whose
  `formJsonConfig.exemptionGraceYears` still covers this year's distance from `startYear`
  (`computeDisabledFormIds`, 1-indexed — the seed year itself is index 1).

`persistEntry` only writes if the key is still absent (`$exists: false` guard) — a concurrent request
that already materialized the same entry wins without a redundant write; the computed value is
deterministic for the same `(ulb, year)` pair either way, so this is safe without a lock.

**Invalidation on `startYear` or seed `disabledFormIds` change**: both wipe the entire `yearAccess`
map before writing the new value, since every derived entry's `computeEntry` result depends on both
(`getEntry`/`peekEntry` never recompute an existing entry, so a frozen entry would otherwise drift out
of sync forever). `UlbService.updateYearAccess` does the wipe itself for `startYear`
(`$set: { yearAccess: {} }`, atomic with the `startYear` write; no-op on a same-value resubmit).
`YearAccessService.setSeedExemptions` does its own wipe for `disabledFormIds`, replacing the whole map
with just the fresh seed entry in one `$set`. Every other year recomputes lazily the next time
something touches it. Not covered: a `formJsonConfig` change (e.g. `exemptionGraceYears`) — an
already-materialized year keeps whatever that config looked like at materialization time; fixing that
needs either an unbounded per-ULB sweep or dropping the never-recompute cache for derived years, so
it's left as a known gap rather than folded into this fix.

## Invariants worth knowing before you change adjacent code

- **Authorize before touching a stub, not after**: `materializeExemptionStubIfNeeded` and
  `revalidateExemptionStubIfNeeded` both write (create/upgrade/reset/delete a document) for whatever
  `ulbId` the caller passed in, before there's necessarily any real document to authorize against. A
  form's `findByUlbAndYear`/`getForm` must call its `validateViewAccess`-equivalent check against a
  synthetic `{ ulb: new Types.ObjectId(ulbId) }` (every such check only ever reads `.ulb`) as the
  *first* thing it does — not after the initial doc fetch, and not only in the "doc still missing"
  fallback branch. `SlbService.getForm` is the reference for getting this right; DUR's and Annual
  Accounts' `findByUlbAndYear` originally authorized only after already writing, letting an
  out-of-scope caller trigger materialize/revalidate for an arbitrary ULB — fixed once found in
  review, but worth checking again for the next form wired into this mechanism.
- **Golden rule**: if a real form document already exists for `(ulb, year, form)`, none of this
  automatic mechanism ever touches it — no automatic re-creation, no re-classification. An
  already-started ULB a state wants excused instead goes through the separate discretionary
  STATE→MoHUA Request Exemption flow (`module/xvi-fc/state/request-exemption` +
  `module/xvi-fc/mohua/request-exemption`) — built for Audited/Provisional AFS (formIds 30/31);
  MoHUA's approve there *does* block on (not silently override) an already-started target section,
  via the same "real progress" check, rather than the automatic path's blanket hands-off rule.
  "Real" excludes an untouched `NOT_STARTED` document with no actual submission on it — Annual
  Accounts' `materializeExemptionStubIfNeeded` does reach into and upgrade such a document in place
  (see "Undoing an exemption" below for why), which looks like it's touching an existing document
  until you know `NOT_STARTED` itself was never real progress to begin with.
  This golden rule is scoped to the automatic mechanism specifically — `claim-eligibility-
  evaluator.service.ts`'s read-only tally applies the opposite precedence for the discretionary
  mechanism (a MoHUA exemption under review or approved there overrides real data too); see that file's own
  bullet above for why that isn't a contradiction of this one.
- Once an entry is materialized, `yearEnabled`/`disabledFormIds` are read directly. No code path
  falls back to `dateOfConstitution` or any other condition once `yearAccess[label]` exists — except
  that changing `startYear` or the seed's `disabledFormIds` both wipe the whole map first (see
  "Invalidation..." above), since every entry's correctness depends on both.
- `submissionScope: 'ONCE_EVER'` forms (e.g. Bank Account/PFMS) never appear in `disabledFormIds` —
  they aren't "exempted," they're "already satisfied elsewhere." They're looked up by `{ulb}` alone
  on GET, returning the same record regardless of which year is requested. The write path guards
  against the underlying `{ulb, designYear}` unique index otherwise letting a second submission in
  a different year create an ambiguous duplicate — see `BankAccountService.assertNoCrossYearBankAccountRecord`.
- `FORM_STATUS.EXEMPTED_ACKNOWLEDGED` (`src/common/constants/form-status.constants.ts`) is terminal
  from the discretionary flow's point of view, but not immutable from this mechanism's own — see
  "Undoing an exemption" below. Written only by this mechanism's own automatic materialization (e.g.
  `SlbService.materializeExemptionStubIfNeeded`) and, in reverse, its own
  `revalidateExemptionStubIfNeeded`. `RequestExemptionMohuaService.approve` (the
  discretionary STATE→MoHUA flow) deliberately does **not** write this status, or anything else,
  into a target form's own collection — an earlier version did, and it repeatedly conflicted with
  that collection's own invariants (e.g. Annual Accounts' `sectionType: 'audited'` universal anchor);
  see `RequestExemptionMohuaService`'s own class-level doc-comment. A MoHUA-approved discretionary
  exemption is a pure display-only overlay instead — `resolveDiscretionary`'s lookup is the only
  source of truth for it, read directly by `listUlbSubmissions` and the ULB-facing exemption banner,
  never by checking this status.

## Undoing an exemption (self-correcting stubs)

`disabledFormIds` can be edited any time (see "edit-anytime" at the top) — including removing a
formId that was previously exempted. Since the materialized stub document is a separate write from
`yearAccess` itself, undoing the exemption there doesn't retroactively touch any stub already
materialized in SLB/DUR/Annual Accounts' own collections. Every read path that could otherwise keep
trusting a now-stale stub forever is made self-correcting instead, by checking a doc's
`isExemptionStub` flag before trusting its stored status:

- **Single-record GET flow** (`SlbService.getForm`, `DurService.findByUlbAndYear`,
  `AnnualAccountsService.findByUlbAndYear`): each service's `revalidateExemptionStubIfNeeded` re-runs
  the same live exemption check the materializer used, and deletes a stub outright once it's no longer
  exempt (never reset to `NOT_STARTED` in place) — this part is uniform across all three. When it
  actually *runs* differs: SLB/DUR only call it when the existing doc's own `isExemptionStub` is
  true (a flat one-document-per-`{ulb, year}` shape, so the doc itself is unambiguously the thing to
  check). Annual Accounts calls it whenever the audited anchor exists at all, stub or not — the
  *unaudited* sibling can independently be the stale stub even when the anchor itself is a genuine,
  untouched `NOT_STARTED` placeholder or a real submission, so gating on the anchor's own flag would
  miss it; `revalidateExemptionStubIfNeeded` checks both documents' flags itself and no-ops if
  neither is a stub. Annual Accounts' own audited anchor is the one document in this mechanism that
  *can* end up reset to a persisted `NOT_STARTED` rather than deleted — see the anchor/sibling
  paragraph below. Once nothing is left to revalidate, the caller falls through to the exact same
  code path a never-visited ULB already gets.

  `NOT_STARTED` is not exclusively an "absence of a document" state, contrary to an earlier version
  of this note — `DurService.findOrInitialize` and Annual Accounts' own `findOrInitialize` both
  persist it as part of ordinary upload initialization (before the real content lands), same as the
  anchor-placeholder case below. What *is* still true, and load-bearing for
  `UlbService.assertNoRealSubmissionsForExemptedForms`: an exemption stub itself is never left at
  `NOT_STARTED` — it's either `EXEMPTED_ACKNOWLEDGED` (materialized/still valid) or deleted (undone),
  and a plain `NOT_STARTED` document with `isExemptionStub` not `true` is never itself the product of
  this mechanism, exemption-wise indistinguishable from "no real submission yet" regardless of which
  code path actually created it.
- **Bulk STATE list overlays** (`listUlbSlbForms`/`listUlbSubmissions` in all three services): these
  resolve `formStatus` live for every candidate ULB regardless of whether a doc has been visited yet,
  so they're widened to distrust a *stub's* stored status the same way they already treat a missing
  doc — falling through to the live check instead of trusting `isExemptionStub: true` data. Purely
  read-time, no write, so a list is correct even for a ULB whose stub was undone but who never
  revisited the form page.
- **`XviFcService.resolveSlbStatus`** (the "Conditions Progress" dashboard's SLB status) has the same
  golden-rule shape and the same widening. Its DUR/Annual-Accounts siblings in the same method have no
  live exemption check at all (a separate, already-known gap, unrelated to undo) — not touched here.

Annual Accounts' anchor/sibling split (see `annual-account.schema.ts`'s own doc-comment) makes the
`audited` anchor's revalidation asymmetric with the `unaudited` sibling's: the sibling is always safe
to delete outright (nothing else resolves against its `_id`), but the anchor can only be deleted once
its sibling document is confirmed gone too — otherwise it's reset in place (cleared stub flags, status
back to `NOT_STARTED`) rather than deleted, preserving the same "anchor exists once either section is
touched" invariant `findOrInitialize` relies on for real uploads.

Undo is deliberately silent — no audit-log entry, mirroring materialization itself (also unlogged).
The admin's actual `disabledFormIds` edit, in `UlbService.updateYearAccess`, is unlogged too; if that
ever needs an audit trail, the write belongs there, not scattered across each form's stub
materialize/revalidate methods, since a bulk-list revalidation is read-only and would never see it.

## Before changing this, read the ADR

`docs/adr/0001-dynamic-year-access-design.md` in this folder — the alternatives that were considered
and rejected (inferring newness from `dateOfConstitution`, a separate `noPriorDataFormIds` field, a
`Map`-typed sub-schema, hand-maintained per-year entries) and what's deliberately deferred.

# PMU Review shared mechanics

Unrelated to Dynamic Year Access above — see the "Scope" note at the top of this file. Backs the 5
`pmu/<feature>/` review modules (`sfc-status`, `gtc`, `devolution-formula`,
`elected-urban-local-bodies`, `fc-unspent-declaration`); each module's own nested
`pmu/<feature>/CLAUDE.md` already names these by file and points here instead of duplicating the
rationale. PMU review of ULB forms is separate: `pmu/ulb-forms` on `common/ulb-form-workflow`, with claim locks from
`ulb-claim-lock.service.ts` (`UlbClaimLockService`, shared with SLB's admin return).

- **`state-form-pmu-review.helper.ts` (`StateFormPmuReviewHelper`)** — the complete-form
  approve/reject mechanics all 5 modules call: `transitionForm` (`$set` + `findOneAndUpdate`,
  throwing `NotFoundException` if the form vanished mid-request) and `writeHistoryIfChanged` (skips
  the history insert entirely when `fromStatus === toStatus`). Modeled on
  `FcUnspentPmuRowReviewDomainService.transitionParent`/`insertParentHistory` plus SFC's/GTC's own
  duplicated `createHistoryEntry` — all three already followed this shape, just copy-pasted per
  form, before being collapsed into one helper. Deliberately agnostic of per-form shape: field
  names, the history snapshot payload, and the remarks field all stay in the caller's
  `setFields`/`buildDocument`. Row-level mechanics (bulk transitions, row history) have no
  equivalent here — see `PmuRowReviewHelper`.
- **`pmu-row-review.helper.ts` (`PmuRowReviewHelper`)** — row-bulk mechanics for the 2 row-bearing
  PMU modules (Elected Urban Local Bodies, FC Unspent Declaration — the only forms with per-row
  review): `getActiveRows`, `loadActiveRowsByIds`, `loadActiveRowsBySelectAllMatching`,
  `filterNotInStatus`, `transitionRows` (one `bulkWrite` + one `insertMany`, skipped entirely when
  every requested transition is already a no-op), `countActiveRowsNotYetApproved`, and
  `getRowSummary`. Extracted from `ElectedUrbanLocalBodiesPmuRowReviewDomainService` and
  `FcUnspentPmuRowReviewDomainService`, which were ~70% structurally identical. Deliberately
  excludes `findForm`/`transitionParent`/`insertParentHistory`/`maybeApproveAfterBulkAction` — an
  adversarial design review confirmed those carry real per-form differences (FC Unspent's
  `auditRevision` bookkeeping and richer history snapshot vs Elected Body's simpler one), not
  accidental duplication. A sibling to `StateFormPmuReviewHelper`, not an extension of it.
  - **`loadActiveRowsBySelectAllMatching`** resolves a bulk approve/reject's "select all N rows
    matching this filter" mode at execution time — re-running the same filter `getRows()` uses
    (minus any manually-excluded ids), scoped to the status the action requires — instead of the
    frontend enumerating every matching row id across pages first. This is the production-grade
    pattern used at scale (Gmail/GitHub/Linear-style "select all matching," not a client-side id
    loop): `BulkApprovePmuRowsDto`/`BulkRejectPmuRowsDto` accept *either* an explicit `rowIds`/`rows`
    array (capped at 1000 — deliberately not the shared `BulkIdsList()` convention's 500, since this
    domain's confirmed worst case is 800 ULBs in one state) *or* a `selectAllMatching` filter plus an
    optional `excludeRowIds` array, enforced mutually-exclusive in each `*-pmu-rows.service.ts`'s own
    `assertExactlyOneSelectionMode`. `selectAllMatching` has no array to cap at all — one bulk write
    regardless of how many rows match.
- **`xvi-fc-reviewer-access.util.ts`** (`hasReviewerAccess`/`assertReviewerAccess`,
  `assertPmuReviewerAccess`) and **`xvi-fc-reviewer-permissions.util.ts`**
  (`buildReviewerFormPermissions`, `buildPmuReviewerFormPermissions`) — the reviewer-scope gate and
  the permissions-object builder, both parameterized by `Scope`/status-gates rather than one
  function per reviewer role, so a future reviewer stage (beyond PMU) needs no new function, only a
  new call site passing its own scope, permissions, and status gates.
  - **MoHUA read-only access.** MoHUA views the same PMU review pages (never approves/returns): every
    MoHUA subrole holds `REVIEW_STATE_SUBMISSIONS_PMU` (the GET gate) but never
    `APPROVE_STATE_SUBMISSIONS_PMU`, and the review-metadata + rows GETs call
    `assertPmuOrMohuaViewerAccess` (PMU, MoHUA, ADMIN) while worklists, approve/reject and bulk row
    actions keep the PMU-only `assertPmuReviewerAccess`. MoHUA's `canApproveForm`/`canRejectForm`/row
    flags therefore always come back false, and it sees the same statuses as PMU (`canPmuViewForm`).
- **`PMU_REVIEWABLE_STATUSES`** (`xvi-fc-form-status-access.util.ts`) — wider than the mutate gate:
  PMU keeps read-only visibility into a form even after it moves on to MoHUA (PMU approval has no
  status of its own; it lands on `UNDER_REVIEW_BY_SO` (15), where the form waits for a claim letter; the SO's approval of the letter then moves it to `UNDER_REVIEW_BY_MOHUA`). Includes `RETURNED_BY_PMU`
  (fixed in passing — it was missing, which would have 403'd PMU viewing a form immediately after
  rejecting it) and `NOT_STARTED`/`IN_PROGRESS` (this same constant doubles as the cross-state
  worklist's own `$in` visibility filter in every module's `getWorklist()`, so PMU can see states
  that haven't reached its queue yet instead of the Form Status filter always showing zero rows for
  them). Safe to widen this way because `canPmuMutateForm`/`assertCanPmuMutateForm` is a separate,
  still `UNDER_REVIEW_BY_PMU`-only gate — broader view access never implies broader mutate access.
- **`STATE_EDITABLE_STATUSES`** (`xvi-fc-form-status-access.util.ts`) includes `RETURNED_BY_PMU`
  alongside the legacy `RETURNED_BY_MOHUA` (and `RETURNED_BY_SO`, 16: a claim letter the SO returned reopens its State forms for correction, resubmitted back to PMU): all 5 state forms now route through a PMU reviewer
  before MoHUA, and a PMU rejection must send the state back into edit/resubmit mode the same way a
  MoHUA rejection always has, or the form would be permanently stuck. Mirrors `ULB_EDITABLE_STATUSES`
  already coexisting on two "returned" stages for the same reason.

Consumers: all 5 `pmu/<feature>/` modules call `StateFormPmuReviewHelper`; `elected-urban-local-bodies`
and `fc-unspent-declaration` call `PmuRowReviewHelper` for row-level mechanics; `fc-unspent-declaration`'s
MoHUA reviewer (`mohua/fc-unspent-declaration/`) hand-rolls its own copy of the same row/parent
write shape rather than calling `PmuRowReviewHelper` directly (pre-dates the extraction), but follows
the same snapshot rule below.

## Only snapshot data when it could actually have changed

Every history/log collection that carries a data snapshot alongside a status change follows one
rule: **populate the snapshot only at the point the underlying data could genuinely become
unrecoverable** (a destructive Excel re-upload replacing the prior dataset version's rows), never
on a pure status transition. `devolution-formula`'s form history established this first; PMU/MoHUA
review for the other forms has no data-edit capability at all (`transitionRows`/`transition`/
`insertParentHistory` only ever carry `rowId`/status/remark — never field edits), so for every PMU
or MoHUA approve/reject:

- `StateFormPmuReviewHelper.writeHistoryIfChanged` callers (`gtc`, `sfc-status`) omit `data`
  entirely rather than re-copying `form.data`, which never changes at this layer.
- `PmuRowReviewHelper.transitionRows`'s optional `buildSnapshot` hook is now wired up by both
  `elected-urban-local-bodies`/`fc-unspent-declaration`'s **PMU** domain services, capturing each
  row's post-transition fields (including `rejectionRemark`) into row-history so a rejection's
  reason survives a later reject→edit→resubmit cycle. `elected-urban-local-bodies`'s own **State**-
  side resubmit call (`state/elected-urban-local-bodies/.../row.service.ts`, reopening a rejected row
  for review) still omits it — writes `snapshot: null` — since that's a separate, narrower call site
  outside this logging pass; revisit if resubmit's own row-history entry should capture the row's
  post-edit content too.
- `insertParentHistory` (PMU, both row-bearing forms, and fc-unspent-declaration's MoHUA copy)
  writes `snapshot: null`/`[]` instead of re-fetching and re-copying every active row — the real
  row-data snapshot already lives on that form's `FINAL_SUBMIT` entry in the same collection.
  `elected-urban-local-bodies` leaves `data` to its schema default here (PMU/MoHUA actions don't
  touch form content); `fc-unspent-declaration`'s PMU/MoHUA copy is the one exception that DOES
  resnapshot `data` on every approve/reject — pre-existing behavior, kept as-is rather than changed
  to match the other forms (see that service's own `insertParentHistory` docblock).

**Elected Urban Local Bodies has no STATE-side row-history writer at all** — after this rule,
*every* row in `xvifc_elected_ulb_row_logs` has `snapshot: null`. Data isn't lost (the parent
`xvifc_elected_ulb_form_logs`'s `FINAL_SUBMIT` entry still has every row), but recovering one row's
data means reading that parent collection's snapshot array, not this one — see
`pmu/elected-urban-local-bodies/CLAUDE.md`. `fc-unspent-declaration`'s row-history collection stays
asymmetric: its STATE-side `finalSubmit` (`FcUnspentDeclarationRowService.insertRowHistory`) still
writes a real, non-null snapshot, since that *is* the point where row data can change.

No ADRs for this section — no concurrency/locking/idempotency machinery lives here beyond what's
described above; see each `pmu/<feature>/CLAUDE.md`'s own "No ADRs" note for why the per-module
write pattern itself doesn't need one either.

## Undoing a PMU decision (`undoDecision`, all 5 `pmu/<feature>/` modules)

PMU can reverse its own approve (`UNDER_REVIEW_BY_SO`, 15) or return (`RETURNED_BY_PMU`, 14) back to
`UNDER_REVIEW_BY_PMU` (13) via the single `POST xvi-fc/pmu/undo` (body `{ type, stateId, yearId, installment? }`; all of the logic lives in `pmu/undo/`: `PmuUndoService` for the three whole-form reviewers, `PmuUndoRowFormsService` for Elected Body / FC Unspent — the five `pmu/<feature>/` review services only report `permissions.canUndo`). Same permission as
approve/reject (`APPROVE_STATE_SUBMISSIONS_PMU`); review metadata exposes the result as `permissions.canUndo`.

- **When it's allowed** (`PmuUndoEligibilityService`): status is exactly 15 or 14 (5 now means the SO has verified it on a claim letter); the caller is PMU (scope, as the
  endpoint's `assertPmuReviewerAccess`) and can approve as PMU; the form's latest history entry is PMU's own decision
  (`13 -> 15|14`, `isPmuDecision`), so a status set any other way (e.g. a pre-PMU State submit straight to 5) has
  nothing to undo; and **no document exists in `xvifc_claim_letter_ulb_locks` for that state + year** (any
  installment, ACTIVE or ACKNOWLEDGED) — a lock means a claim letter was built on these statuses. Abandoning a draft
  releases its locks, so "no lock" is "no claim letter in use". 14 stops being undoable on its own once the State edits (a draft save
  sets status 2). FC Unspent additionally refuses once MoHUA has decided any row (acknowledged/returned).
- **Writes**: status back to 13 and `rejectionRemarks` cleared; row forms (Elected Body, FC Unspent) reopen *every* active
  row at 15/14 to 13 with `rejectionRemark` cleared — PMU re-reviews all of them. The form write is conditional on the
  expected status (`StateFormPmuReviewHelper.transitionForm`'s `expectedStatus`) so a concurrent decision gets a 409
  instead of being overwritten. Every undo runs in one transaction (status, both history entries, and for row forms
  every row), so a form is never reopened without its undo record; row forms abort if any row moved, and Elected
  Body also if a State upload replaced the dataset the rows were read from (`expectedFields: activeDatasetVersion`).
- **Undo vs. a claim letter starting** (`touchClaimUndoGuard`): the undo's lock check runs inside that transaction,
  and both the undo and every claim-letter lock insert (create, edit, new version) write one guard document per
  State + year (`xvifc_claim_undo_guards`) in their transactions. Overlapping ones get a write conflict (409, retry);
  an undo that commits first is caught by the claim's own status re-check (`assertNoDrift`).
- **Logging** (`writeUndoHistory` / `PmuRowReviewHelper.undoRows`): two entries, `15|14 -> 10 (UNDO) -> 13`, action
  `PMU_UNDO`, on the form history and — per row — the row history. Status 10 is a log-only marker, as on the ULB
  forms; the row-history schemas therefore accept `ROW_HISTORY_STATUS_VALUES` (live row statuses + UNDO) while live
  rows still use `ROW_REVIEW_STATUS_VALUES`. The second entry is stamped 1 ms later so `changedAt` ordering holds;
  the remark being cleared rides on the first entry so the reason survives in history.
- No email is sent on undo (the State's "returned" email already went out; the bell clears by itself).

## Mark Ineligible (TS-1490)

PMU's whole-form Return on any of the 5 State forms takes an optional `markIneligible` (`RejectPmuFormDto`). Ticked,
the reject also sets `markedIneligible: true` on the form; the status is the same 14 and nothing else changes (State
screens, claim eligibility, emails). `StateFormPmuReviewHelper.transitionForm` writes `markedIneligible: false` on every
other PMU status write (approve, plain Return, row-review settle, Undo), so an old flag can never come back.
`UlbStateConditionsService` lists a form in `ineligibleForms` only while it is flagged **and** still at 14, so the
State's resubmit hides it without touching the State-side submit code. Every ULB of the State sees those remarks above
its Conditions list.
