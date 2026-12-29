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
  discretionary exemption request (5 requested, 6 returned, 7 approved; `exemptionStatuses` on the row, read from each
  criterion's `discretionaryExemptions`, no extra query) is under **Exemption** only, the rest under Eligible or
  Ineligible. `counts.buckets` feeds the toggle; `counts.eligible` / `ineligible` stay the claimable figures the summary
  prints. `exemptionStatus` filters within the bucket. Automatic new-ULB exemptions are not requests and stay out of it.
  A returned request counts only while that condition still fails (`liveExemptionStatus`, the same rule as the State
  claim letter's row note): it is tagged in its cell ("(exemption returned)"), which the letter never prints. Once the
  ULB's own data passes, the ULB is a plain Eligible row; the request stays 6 for good, as history.
- **Cells** come from `buildAnnexureCell` (the letter's text), except that a failed ULB-owned form shows its own status
  ("Not Started", "In Progress", "Returned"...) instead of "No" (`buildLiveConditionCell`). The 14th FC unspent column
  comes back as Rupees in `amounts` (its cell holds only the exemption note) so the page shows it in its own units,
  and headers drop the "(₹ lakh)" the letter prints. The letter itself is unchanged.
- **Cache:** the condition check runs over the whole State (filters, counts and totals need every row) with the fresh
  `resolveUlbLevelEligibility`, because cell text needs `perCriterion`. It is cached 15 minutes in Redis
  (`mohuaUlbEligibility:v3:<env>:<state>:<year>:<inst>:<IST day>`, ids lower-cased; bump the version when the cached
  row shape changes; the day is there because an Elected Body term can end overnight, state/claim-letter ADR 0012). The key, its env part and the clear live only in `mohua-ulb-eligibility.cache.ts`. `refresh=true` rebuilds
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
- **Entry points (UI):** the State page's Claim Letters panel, the State's claim letters header, and the claim letter
  header (filtered to its `batchNumber` via `?batch=N`; a returned letter opens the whole State).
- **Term flags:** each row carries `flags` and `details` per column. An Elected Body cell is `ENDED` (its text is
  "Expired", a stable filter value, and it fails) or `FLAGGED` (ends within formjson 23 `rowExpiry.flagWithin`; the
  hover text gives the date). Exempted and returned rows are never flagged, nor rows past SO approval (formjson 23
  `rowExpiry.skipRowStatuses`, default 5 and 7).
- Rows are sorted by bucket (eligible, exemption, ineligible), each A to Z, once per build.
- Search (`escapeRegex`) matches the name and the code the page shows: the census code, or the SB code when there is
  none. Search, filters and paging run in memory over the cached rows; counts are State-wide, before filters.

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
