# MoHUA Claim Letters

MoHUA's Claims & Submissions screens and the SO's approve and return. The endpoints and the SO flow are described in
the root `CLAUDE.md` (the `claim-letters` entry); this file covers only what isn't obvious from there.

## ULB Eligibility page

`GET ulb-eligibility/:stateId/:yearId/:installment` (`mohua-ulb-eligibility.service.ts`) lists every ULB of a State,
live: the claim letter's annexure columns, Eligible / Ineligible, and the letter holding it. MoHUA, DoE, PMU and Admin
can read it (`assertViewScope`), the same as the other claim letter reads.

- **Eligible** means every ULB-level criterion passes and the ULB has a devolution allocation (`NO_ALLOCATION`
  otherwise). A failed State condition is returned as `stateGate`, a banner, not as every ULB being ineligible. Being
  in a letter is the `batch` cell, not ineligibility. This differs from the State's ULB picker on purpose.
- **Buckets:** the page's toggle splits the ULBs three ways that add up to the total (`rowBucket`): a ULB with any
  exemption (`exemptionStatuses` on the row, no extra query: a discretionary request at 5 requested, 6 returned or 7
  approved, read from each criterion's `discretionaryExemptions`; 12 for a new ULB's automatic one, read from the
  evidence's `exemptionKind`) is under **Exemption** only, the rest under Eligible or
  Ineligible. `counts.buckets` feeds the toggle; `counts.eligible` / `ineligible` stay the claimable figures the summary
  prints. `exemptionStatus` filters within the bucket ("Newly Formed ULB" on the page is 12).
  A returned request counts only while that condition still fails (`liveExemptionStatus`, the same rule as the State
  claim letter's row note): it is tagged in its cell ("(exemption returned)"), which the letter never prints. Once the
  ULB's own data passes, the ULB is a plain Eligible row; the request stays 6 for good, as history.
- **Cells** come from `buildAnnexureCell` (the letter's text), except that a failed ULB-owned form shows its own status
  ("Not Started", "In Progress"...) instead of "No" (`buildLiveConditionCell`). Every return (4, 6, 14, 16:
  `isReturnedStatus`) reads just "Returned", whoever sent it back, so a column filters on one value (program team,
  2026-12-14); SLB at 4 is the Portal Admin's return, never the State's. The 14th FC unspent column
  comes back as Rupees in `amounts` (its cell holds only the exemption note) so the page shows it in its own units,
  and headers drop the "(₹ lakh)" the letter prints. The letter itself is unchanged.
- **Request behind a cell:** `requests` (one per column, like `amounts`) carries the State's current request where the
  cell shows one ("Exemption requested", "Exempted", "(exemption returned)"); the page opens it on click. The cached row
  keeps only `requestFormIds`; the details are read live for the page's rows (`ExemptionRequestDetailsService`), since
  they carry signed links.
- **Why a cell is "Newly Formed ULB":** `autoExemptCells` (one per column) marks the cells the page opens on click, and
  `autoExemption` (one per row) carries the constitution date, gazette and exempted forms Portal Admin approved the new
  ULB with (`AutoExemptionDetailsService`, TS-1605). Also read live for the page's rows; the cached row keeps only
  `autoFormIds`. A form the State's live request covers is not automatic, so the two cards never claim the same form.
- **Cache:** the condition check runs over the whole State (filters, counts and totals need every row) with the fresh
  `resolveUlbLevelEligibility`, because cell text needs `perCriterion`. It is cached 15 minutes in Redis
  (`mohuaUlbEligibility:v8:<env>:<state>:<year>:<inst>:<IST day>`, ids lower-cased; bump the version when the cached
  row shape or cell text changes, as v7 did for the Elected Body term flags and v8 for "Newly Formed ULB"; the day is
  there because a term can end overnight, state/claim-letter ADR 0012). The key, its env part and the clear live only in
  `mohua-ulb-eligibility.cache.ts`. `refresh=true` rebuilds
  it, but only once the cached copy is over a minute old (`MOHUA_ULB_ELIGIBILITY_REFRESH_FLOOR_SECONDS`), so repeated
  clicks don't re-run the State. `asOn` is stamped when the build starts, so a copy is never newer than its data. Builds
  made together in one process share one run. Redis is only a cache: a failed read or write is logged and the page is
  built without it.
- **Also cleared by PMU** approve, return and undo of a ULB form, and by the State's undo (`UlbFormWorkflowService`).
- **Cleared on MoHUA's own decisions:** the batch cell is live but the cells are cached, so right after a decision one
  row could show a new letter status beside old exemption text. The SO's approve and return (`clearCache`, after their
  transaction commits) and a MoHUA exemption decision made on its own (`clearMohuaUlbEligibilityCache`, called by
  `mohua/request-exemption`) drop that State's check, so the next open rebuilds it. A clear bumps a generation counter
  (`<key>:gen`, expiring a day after its last bump) and deletes the key. It is not awaited: the decision is already
  saved, and a Redis outage must not hold its response. A build reads the generation before its queries and caches its
  rows only if it is unchanged after; it reads it once more after the write and deletes what it wrote if a clear
  landed in between. A failed generation read counts as a change (it can't tell "never cleared" from "just
  cleared"), so nothing is cached and a written entry is dropped; a request whose first read fails builds on its own,
  without joining a build in progress. The in-process share is keyed by generation too. So a build that was running at the decision, on
  any instance, is returned but never left cached, and later requests don't join it. Every other change (ULB and State
  forms, PMU decisions) waits for Refresh. Removing the cache was weighed on 2026-12-03 and kept: the page filters and
  pages on the server, so without it every click would re-check the whole State.
- **Live part:** the ULB locks and their letters are read on every request (two queries), so a new draft, submit or
  return shows at once. Returned letters hold no locks, so their ULBs show as in no letter. The letter query keeps
  only letters still holding ULBs (`MOHUA_ULB_ELIGIBILITY_LETTER_STATUSES`, not abandoned), since a return can commit
  between the two reads, and only READY ones: a letter mid-build already holds locks but may yet be rolled back. A
  draft (2) is not
  `linkable`: MoHUA's letter pages list only `MOHUA_CLAIM_LETTERS_LISTED_STATUSES`.
- **Entry points (UI):** embedded on the Overview and on the State page (MoHUA and PMU, the default of its ULB toggle),
  the State page's Claim Letters panel, the State's claim letters header, and the claim letter header (filtered to its
  `batchNumber` via `?batch=N`; a returned letter opens the whole State).
- **Term flags:** each row carries `flags` and `details` per column. An Elected Body cell is `ENDED` (its text is
  "Expired", a stable filter value, and it fails) or `FLAGGED` (ends within formjson 23 `rowExpiry.flagWithin`; the
  hover text gives the date). Exempted and returned rows are never flagged, nor rows past SO approval (formjson 23
  `rowExpiry.skipRowStatuses`, default 5 and 7).
- Rows are sorted by bucket (eligible, exemption, ineligible), each A to Z, once per build.
- **Column filters:** `name` and `code` match a part (`escapeRegex`); code is the one the page shows, the census code
  or else the SB code (`shownCode`). `cell` (`KEY:value`, repeatable) must equal that condition column's text; an
  unknown or amount key is ignored. `search` and `condition` are still accepted for an older UI during a release; the
  current UI sends neither.
- **Sort:** `sortBy` (name, code, batch, tied, untied) runs after the filters and before paging, so every page follows
  one order. It is stable, so ties keep the bucket order; an empty value goes last both ways.
- Filters, sort and paging run in memory over the cached rows. `counts` (the tabs and the summary) is State-wide,
  before filters.
- **Dropdown choices count like Excel** (program team, 2026-12-14): `columnOptions` (each non-amount column's values)
  and `batchOptions` count the rows that pass every other filter, the tab included, but not that dropdown's own, so
  any choice returns rows and the picked one doesn't hide the rest. A dropdown with no filter of its own reuses the
  filtered rows; only a filtered one re-runs the match (columns x rows, in memory).

## SO marks on SFC and GTC (TS-1507)

The letter page's State form cards let the SO mark SFC (22) and GTC (35) Approved or Returned
(`PUT letter/:id/state-form/:formId/decision`, `decideStateForm`), stored as `soStateFormDecisions` on the letter. They
work like a ULB's `soDecision`: nothing moves on the mark. The letter's approve is refused while either is RETURNED;
the UI ticks a RETURNED form in the letter's Return dialog, and the return still takes its `stateFormIds` from the
body. A mark needs the letter at 15 and the form returnable (the same `describeStateForms` check the return uses);
clearing (PENDING) is always allowed while at 15. The write is one pipeline update conditional on status 15, so a mark
never lands on a letter that was just approved or returned. Marks are left on the letter after it closes (history).

## Recommended to DoE (TS-1623)

`overview.recommendedToDoe` (`GET :yearId/:installment`) and `recommendedToDoe` (`GET state/:stateId/:yearId/:installment`)
add up the OMs whose signed e-Office copy MoHUA uploaded (`xvifc_oms` status `SIGNED_UPLOADED`); a generated OM does
not count. Each OM counts with its own `totalAmount` and `ulbCount`, frozen at Generate (the letter's claimed total),
so an SO edit to the OM's text does not change the figure. Only OMs on the response's listed letters count (one query
per endpoint, matched in memory by `sumSignedOms`), and the national figure only for the listed States, so it equals
the sum of the State pages. The signed upload does not change the letter's status: it stays in `approved`. Released
by DoE is not tracked; the UI shows "Coming soon".

## The State's request in the claim letter review (TS-1619)

`GET letter/:id/ulbs` adds `request` (ground, details, document link) to each of a ULB's `exemptions`, whatever MoHUA
decided. It is the request as filed when the letter was submitted: a State can file again after a rejection, which
overwrites the entry, so the details service then reads the older one from the form logs.

Each row also carries `autoExemption` (TS-1605), as on the ULB Eligibility page: the forms are the ones the letter
recorded (`eligibilitySources`), the gazette and date the ULB's current ones. `ulbStatus` ignores it: an automatic
exemption has nothing for MoHUA to decide, so the ULB is returned and approved as any Eligible one.

## SO letter table: term flags and the bulk mark

- `GET letter/:id/ulbs` takes `expiryBefore` (default from formjson 23) and `flaggedOnly`, and returns `expiry`
  (cutoff, `flaggedCount`, `flaggedUlbIds` across the whole letter) plus an `expiry` per ULB
  (`MohuaClaimLetterExpiryService`: two reads, the batch's Elected Body sources then their rows by `$in`). A term
  that ended after `submittedAt` is `afterSubmission`: the SO approve re-checks as of that day, so it doesn't block.
  A letter at a `rowExpiry.skipRowStatuses` status (default 5 and 7: approved) gets `expiry: null` and no row flags,
  with no reads; `flaggedOnly` then lists no ULB.
- `PUT letter/:id/ulbs/decision` marks many ULBs RETURNED with one remark and picks, in one `bulkWrite`. Same
  permission as the single mark. A ULB eligible via exemption, or already marked, is skipped and named (`skipped`),
  so the SO decides it one by one. The UI sends `flaggedUlbIds` with `rowFormIds: [23]`.
- Both marks run in a transaction that first pins the letter at 15 (`withLetterUnderSoReview`), and approve and
  return re-read the marks inside theirs, so a mark can't land on a letter that was just decided (state/claim-letter
  ADR 0012).

## Known gaps

- A ULB held by a letter but no longer in the expected set (e.g. deactivated) is not listed.
- Installment 1 only, like the rest of the claim letter flow.

No ADRs exist for this module; the cache trade-off above is recorded here.
