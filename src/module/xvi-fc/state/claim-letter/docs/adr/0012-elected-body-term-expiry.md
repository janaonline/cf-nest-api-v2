# 0012 - Elected Body term expiry: flag, return, block only ended

## Status

Accepted (2026-12-22).

## Context

Elected Body (formId 23) eligibility read only `electedBodyStatus`: Constituted and 6th Schedule passed, and
`dateOfExpiry` was never read. The program team's rule: a ULB is eligible while its body is constituted, and again
once the record holds the new term after an election. Expiry must not change a row's data or status. Reviewers
(PMU, then the SO) should see terms that have ended or end soon and return them in one click. The State must not be
able to build a letter with a ULB whose term has already ended.

## Decision

Config lives in formjson 23 `claimEligibility.evaluator.config.rowExpiry`:
`{ dateField, appliesToValues, excludeEnded, flagWithin, filterWindows, skipRowStatuses }`. The formjson DTO validates it on save
(400). Reads are lenient: a bad block is logged and skipped. The rule is in `common/utils/row-expiry.util.ts`.

- **Days are IST calendar days.** A row is ENDED when its date is before today (the expiry day itself still counts).
  It is FLAGGED when its date is before the cutoff (today + `flagWithin`, default `1w`; months clamp to the month
  end). A checked row with no date counts as ENDED. Only `appliesToValues` (Constituted) are checked; 6th Schedule,
  Not Constituted and exempted ULBs are never flagged.
- **A picked cutoff** must be a real calendar day (`IsIsoCalendarDay`: 2027-02-30 or 2026-99-99 is a 400, not
  2 March or no filter). A day before today is raised to today, so ended terms stay in the count and in "only
  these"; a page left open past midnight still loads. PMU "select all matching" refuses an unreadable cutoff rather
  than drop it, which would reach every pending row.
- **Claim block (State):** with `excludeEnded`, an ENDED row is INELIGIBLE in the evaluator. The picker, saved rows
  and submit refuse that ULB with "Elected body term ended on <date>". A FLAGGED ULB stays claimable and shows a note.
- **SO approve** re-checks as of the letter's `submittedAt` day, so a term that ended after submission does not
  block it. The SO table shows that ULB as flagged ("after the claim letter was submitted").
- **PMU:** the rows list carries `expiry` per row and `data.expiry` (cutoff, windows, counts). "Return N rows"
  bulk-rejects the pending rows ending before the cutoff (`selectAllMatching.expiryBefore`, one remark). PMU then
  approves the others, and the form settles to Returned with the existing email.
- **SO:** `PUT letter/:id/ulbs/decision` marks every flagged ULB RETURNED with the Elected Body row picked, in one
  `bulkWrite`. A ULB eligible via exemption, or already marked, is skipped and named for a one-by-one decision.
  Every mark (one or many) runs in a transaction that first writes the letter pinned at 15 (`soMarksUpdatedAt`,
  not `revision`), so it can't land on a letter another reviewer has just approved or returned: one side gets the
  busy 409. Approve reads the marks again inside its transaction, and return refuses if they changed since it read
  them. A ULB another reviewer marked first is reported as skipped, not as marked.
- **Everywhere else:** the annexure prints "Expired (<date>)", and the Claim Eligibility cell shows "Expired" (cache
  `v3` plus the IST day). The ULB state conditions and MoHUA's State ULB list say the same. Both exemption gates
  treat an ENDED row as not eligible, and post-submission correction opens rows ending before the cutoff.
- **After SO approval:** a row whose `rowStatus` is in `skipRowStatuses` (default `[5, 7]`: the SO approved the
  letter claiming it) is no longer checked. It is never flagged or blocked on any screen, and the bulk returns and
  post-submission correction skip it. The SO letter page sends `expiry: null` for a letter at one of those statuses,
  so its cutoff box and icons go away. The claim was checked as of its submit day; nobody can act on it after that.
  `[]` keeps the flags on for good, and adding 15 would hide them from the SO as well.
- **No block in the config:** there are no claim block, notes or annexure text. The review screens still flag using
  the default term field, `1w` and `[5, 7]`.

## Consequences

- Nothing is written to a row because of expiry. A ULB becomes claimable again as soon as the State enters the new
  term.
- Caches that hold eligibility (letter display, document preview, Claim Eligibility) add the IST day to their key,
  so a term ending overnight is seen the next morning.
- Installment 2 is not built. Its letters would need the term checked again for rows at 5/7: change
  `skipRowStatuses` then, or key it by installment.
- Known gap: on branches with "Back keeps your place" (TS-1604), the SO letter page's cutoff and "only flagged"
  are not kept after Back; the user chose to leave this for now.
- Turning the block off is a formjson change (`excludeEnded: false`) through the PATCH, which clears the formjson
  cache. A direct DB edit would not clear it. With the block off, an ended term can be claimed but still reads
  "Expired (<date>)" in the annexure and on the Claim Eligibility page: it is true, and MoHUA should see it.
