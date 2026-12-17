# 0002 - Bulk admin actions: per-State chunked transactions, partial success

Status: Accepted (2026-12-05). Builds on 0001; the rules of a single action are unchanged.

## Context

After the single "Return to ULB" went live, the program asked for two more ways to run it: tick several ULBs on the
list and return them with one remark, and return every eligible ULB of a picked State. A State can have several
hundred SLBs at 8. Every ULB must be returned against its own record with its own log row, and ULBs in a claim letter
must be left out. The other forms' bulk decisions (Bank Account, DUR, Annual Accounts) loop the single decide method
one record at a time (`runBulkDecision`, capped at 500), which is 6-7 round trips and one transaction per record:
too slow for a whole State inside one HTTP request.

## Decision

- **Partial success.** Each ULB gets the single action's checks: expected status, `fromStatuses`, a State on the form,
  and no claim-letter lock. A ULB that fails is skipped with its reason; the rest go ahead. The response uses the
  other forms' bulk shape (`batchId`, `total`, `succeeded`, `failed`, `results`), keyed by ULB.
- **Chunks of one State, one transaction each** (`BULK_CHUNK_SIZE`, 200). The service groups the ULBs by their
  form's State, then per chunk: re-read the records in the session, touch the claim guard once for that State + year,
  check locks in one `$in` query, and write the eligible forms. Queries per chunk are constant, never one per ULB.
- **Each write is its own record's.** `applyActionBulk` sends one `updateOne` per form, filtered by its own `_id` and
  the status just checked, and builds each log row from that form alone (ids, From, the values read in the same
  transaction). If the write matches fewer forms than it sent, the whole chunk rolls back and its ULBs come back as
  "changed at the same moment"; earlier chunks stay committed. A write conflict is treated the same way, including
  one on the claim guard (which the guard reports as a `ConflictException`).
- **`batchId`** (a UUID per request) goes on every log row and `adminDecision`, matching the other forms' log rows, so
  the audit shows which returns came together. The timeline shows "(bulk)".
- **State-wide = preview, then the same POST.** `GET bulk-preview` lists the State's forms at the action's
  `fromStatuses` within the list page's own ULB scope (`SlbSubmissionsListService.listForStatuses`, so the count
  matches the tile), split into eligible and excluded with the reason. Confirming posts the eligible list with each
  ULB's expected status, and every check runs again.
- **Emails stay one per ULB**, after commit, through a batched notify (template read once, recipients and names in
  batched queries). Still controlled by the action's `notifyUlb`.
- The single-ULB path keeps its own queries; the adapter shares only the block wording, the decision and the log-row
  builders with the bulk path, so the two can't drift.

## Consumers

- `admin-form-actions.service.ts` (`previewBulk`, `performBulk`, `applyChunk`)
- `ulb/slb/services/slb-admin-action.adapter.ts` (`findRecords`, `getBlockReasons`, `applyActionBulk`,
  `notifyUlbBulk`, `findCandidates`)
- `common/reminders/form-returned-notification.service.ts` (`notifyReturnedForCorrectionBulk`)
- The UI's list page (checkbox column, State-wide button) and its bulk dialog

## Consequences

- A request can end half-applied by design: the result lists each ULB's outcome, and a retry with the same list skips
  the ones already returned (their status moved).
- A chunk rolls back as a whole on any conflict, so one ULB changing mid-request can skip up to 199 others in its
  chunk. The admin retries those; they are listed.
- One request takes at most 1000 ULBs (`ADMIN_BULK_MAX_ITEMS`); the largest State has fewer SLBs.
- A new form's adapter must implement the bulk methods too; config alone still enables nothing.
