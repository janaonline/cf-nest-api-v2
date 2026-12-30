# Claim Letter

State-facing feature: a State selects ULBs from its Devolution Formula allocation and assembles
them into a "claim letter" batch, which then moves through a State → MoHUA review workflow. V1
supports Installment 1 only.

## Before changing anything here, read the relevant ADR

Each decision below is cited from several files; read the ADR, not just the local comment:

- [docs/adr/0001-idempotent-retry.md](docs/adr/0001-idempotent-retry.md) - retry safety for create,
  edit and submit, and the concurrency model of each later mutation.
- [docs/adr/0002-batching-and-locks.md](docs/adr/0002-batching-and-locks.md) - the batch slots (up to the cap),
  per-ULB locks, the build stages, stale-`BUILDING` recovery and the edit-lock lease.
- [docs/adr/0003-workflow-transitions.md](docs/adr/0003-workflow-transitions.md) - which mutations
  write history, when the signed letter is cleared, and the submit preconditions.
- [docs/adr/0004-one-active-batch.md](docs/adr/0004-one-active-batch.md) - superseded by ADR 0009; history only.
- [docs/adr/0005-exemptions-under-review.md](docs/adr/0005-exemptions-under-review.md) - an exemption
  request under MoHUA review or approved counts; how the claim follows a later decision.
- [docs/adr/0006-claim-amount-switch.md](docs/adr/0006-claim-amount-switch.md) - the claim is the
  allocation unless formjson 26 `meta.claimAmountEditable` is on, and how to turn it back on.
- [docs/adr/0007-so-review-stage.md](docs/adr/0007-so-review-stage.md) - the MoHUA Section Officer's approve
  and return: the fresh re-check, exemptions in the letter's transaction, frozen rows, form history, emails.
- [docs/adr/0008-ref-no-after-a-return.md](docs/adr/0008-ref-no-after-a-return.md) - a letter built in a slot a
  returned letter held gets `-R<n>` in its Ref No and file names (`resubmissionNumber`).
- [docs/adr/0009-parallel-claim-letters.md](docs/adr/0009-parallel-claim-letters.md) - several letters in draft and under
  review at once, up to formjson 26 `meta.maxClaimLetters`; what a State form return does to the other letters; the
  last-letter rule; one State's submits and SO decisions one at a time.
- [docs/adr/0010-last-letter-rule-switch.md](docs/adr/0010-last-letter-rule-switch.md) - formjson 26
  `meta.lastLetterNeedsAllUlbs` (on unless `false`) switches the last-letter rule off; then the last draft submits
  with the State's confirmation (`confirmedUlbsLeftOut`, the count it was warned about; more left out is a 409
  `ULBS_LEFT_OUT_NOT_CONFIRMED`), and the history row keeps the ULBs left out (`ulbsLeftOut`).
- [docs/adr/0011-waiting-statuses-from-config.md](docs/adr/0011-waiting-statuses-from-config.md) - the statuses a
  ULB form waits at come from its gate (minus 5/7/12) plus the letter's frozen `statusAtEvaluation`, not a fixed 8.
- [docs/adr/0012-elected-body-term-expiry.md](docs/adr/0012-elected-body-term-expiry.md) - formjson 23
  `rowExpiry`: a ULB whose Elected Body term has ended (IST day) can't be claimed; one ending before the cutoff is
  only flagged; the SO re-checks as of `submittedAt`; flags stop once the SO approves (`skipRowStatuses`); nothing
  is written to the row.

## Layout

- `claim-letter.controller.ts` - every route under `xvi-fc/state/claim-letter`. Reads need
  VIEW_STATE_FORMS; create, edit, abandon, signed-file upload and letter-details save need
  PREPARE_GRANT_LETTERS; submit needs FINAL_SUBMIT_TO_MOHUA.
- `services/assembly/` - writes a batch's locks and children: create, edit and abandon, plus
  `createNewVersion` and `acknowledgeLocks` (no caller in V1). The only other writer is the recovery
  cleanup, which deletes a stale `BUILDING` batch with its children and locks through the same
  shared helper. Everything else only reads, or writes the parent document alone.
- `services/eligibility/` - the State-level gate, per-ULB criteria, Devolution allocations and claimed
  totals. Its cached `*ForDisplay` methods serve read-only display paths only; create, edit, submit
  and the letter always evaluate fresh.
- `services/main/claim-letter.service.ts` - read paths (eligibility summary, claim context, detail,
  history) and the signed-file upload. The history filters by Status (in the State's terms) and batch, and sorts by
  column (`helpers/claim-letter-history.helpers.ts`); Last activity, newest first, by default. `meta.batchNumbers`
  (the batches the State has used, over its whole history) feeds the Batch filter, so it never shows the cap. The cap
  messages (`helpers/claim-letter-cap.helpers.ts`) don't name the number either (TS-1540).
- `services/ulb-options/` - the ULB picker: every expected ULB with its ineligibility reason. A ULB
  locked in another letter carries that letter's number, `-R<n>` and status label (`claimedInBatch`), whatever its
  eligibility; order is eligible, ineligible, then in another letter. The reason text (`ineligibleReasonDetail`)
  comes from `helpers/claim-letter-ineligible-reason.helpers.ts`, shared with the selected-ULB table and a refused
  save, so the State reads one reason everywhere. `limit` goes up to `CLAIM_LETTER_MAX_ULBS`
  (1000), so the page loads every ULB in one call and searches, pages and selects locally.
- `services/ulb-rows/` - the batch's selected-ULB table, with a display-only eligibility re-check.
  `limit` goes up to `CLAIM_LETTER_MAX_ULBS`, so the page loads a whole batch in one call. Each row
  carries `stateGatePassed`, so the page can tell a State-level failure (no ULB can be claimed) from
  ULBs it could remove, and `ineligibleReason` (null when the State gate fails: the page's banner covers that).
- `services/submit/` - submit (`IN_PROGRESS -> UNDER_REVIEW_BY_SO`, 15: the MoHUA Section Officer reviews it
  first) and its checks (ADR 0003).
- `services/form-status/` - `ClaimLetterFormStatusService`, called by the SO's approve (mohua/claim-letters): in the
  caller's transaction it moves the letter's forms to 5. State forms (and the selected ULBs' Elected Body / FC Unspent rows, plus their Devolution
  rows: `rowStatus` is null until this move, then 5) come from the
  evidence frozen on the letter, from 15; each selected ULB's forms (Annual Accounts, Bank Account, SLB, DUR) are found
  live at their waiting statuses (ADR 0011: 15 once PMU review is on, 8 for SLB) through the enabled ULB-level form-json sources, so a letter built before a ULB form became a condition
  still moves it (a ULB the letter recorded as exempt for a form is skipped). One conditional `updateMany` per
  collection. The forms the evidence relied on are also the claim lock guard: if one changed after submit (e.g. a
  State undo of a ULB approval, or a deleted form or row) the whole approval is refused (409). Each form or row
  it moves also gets a row in that form's own history collection, in the same transaction (ADR 0007; Devolution
  rows have none; SLB's rows also carry the From status and SLB's configured labels for the Portal Admin's timeline,
  see admin/form-actions).
  `returnFormsForCorrection` is the SO's return (mohua/claim-letters `return`): only what the SO marked goes to 16
  (Returned for Correction), everything else keeps its status. The SO marks each ULB first (its `soDecision` on the
  claim ULB row); the return takes each RETURNED ULB with its own picks and remark, plus the State-wide forms (SFC,
  GTC) with the State remark. For a row form (Elected Body, FC Unspent, Devolution) picked for a ULB, that ULB's row
  goes to 16 with its remark (`rejectionRemark`), and the form has to move with it because a row is only
  State-editable while its form is (the form's own `rejectionRemarks` is the State remark, or a pointer to the rows).
  An "Eligible via exemption" ULB is returned through its exemptions instead (`soDecision.rejectExemptionFormIds`,
  rejected by the MoHUA service in the same transaction; see ADR 0005), so it reaches this writer with nothing to
  reopen. A RETURNED ULB's picked form goes from its waiting status (15, or the 8 the letter froze; ADR 0011) to 16 with that ULB's `mohuaDecision` note; Annual Accounts also marks every State-approved document's `stateDecision` RETURNED
  with the SO's note (an approved document can't be re-uploaded), so the ULB sees Re-upload and must re-upload each
  before resubmitting, exactly as after a State return. The fix goes back through PMU (13) / the State (3). Devolution's final submit clears its
  rows' 16 back to null (no PMU row review there). The returned letter itself is closed: status 16 plus
  `isAbandoned: true`, so its batch slot and ULB locks are free and the State builds a new letter; MoHUA still lists
  it, and the State summary labels it by status, not "Discarded". Each reopened form or row is in the history row's
  `rejectedSourceRefs`. The State's `getDetail` turns them into `returnSummary` (State forms, returned ULBs with
  their forms and remark; `buildReturnSummary`) for a letter the SO returned itself, never for one returned with
  another letter (`returnedWith`). Form names: `CLAIM_LETTER_FORM_NAMES`, shared with the MoHUA return emails.
- `services/history/` - the only writer of `ClaimLetterBatchHistory` (ADR 0003).
- `services/recovery/` - the hourly stale-`BUILDING` cleanup (cron) and `detectAnomalies`, a
  read-only report.
- `services/document/claim-letter-document.service.ts` - the letter as a display-ready model (see
  "The letter").
- `services/document/claim-letter-docx.service.ts` - renders that model to an A4 .docx (`docx` npm):
  portrait covering letter, landscape annexure, yellow-highlighted placeholders, column widths from
  the column `kind`. Always built fresh, never from the preview cache; `generateForDownload` checks
  the mandatory letter details first, so every download path has that gate.
- `services/letter-details/` - the State-entered letter details (see "Letter details").
- `services/final-pdf/` - the final claim letter that goes to MoHUA (see "Final claim letter").
- `services/form-json/` - this feature's own formjson (formId 26, `CLAIM_LETTER_FORM_ID`): the
  `signedClaimFile` field, the claim-amount switch `meta.claimAmountEditable` (off unless `true`; ADR 0006) with its claimed-vs-allocated band (`meta.varianceLowerPercent` / `varianceUpperPercent`, else
  `CLAIM_LETTER_VARIANCE_*_PERCENT`, used only while the switch is on), `meta.letterDetailKeys`,
  `meta.letterDetailSkipPrefill`, `meta.mergeDocuments`, `meta.maxClaimLetters` and `meta.lastLetterNeedsAllUlbs`
  (ADR 0010). Invalid entries are logged and skipped.
  `loadFormConfig` fetches the document once per call and derives all of it; never add a second
  fetch for another part of the same document.
- `helpers/` - pure functions (amount arithmetic, content hash, summary mapping, permissions, letter
  text and annexure cells, annexure column widths and alignment - also used by the MoHUA OM's PDF), except `claim-letter-build-cleanup.helpers.ts`, the delete shared by both
  stale-build reclaim paths, and `claim-letter-sfc-exemption.helpers.ts`, the Entire State SFC
  exemption read shared by Row B and the letter details (ADR 0005).
- `constants/`, `types/`, `dto/` - limits and letter constants, response shapes, request validation.

## The letter

`ClaimLetterDocumentService` builds one model (`types/claim-letter-document.types.ts`: paragraphs of
runs, `placeholder` runs for blank State fields) for both the portal preview and the .docx, so the
two can never disagree; the frontend renders the backend's text verbatim.

- Rows C-K and both annexure lists come from a fresh `resolveUlbLevelEligibility` over the State's
  expected ULBs plus the batch's own; the State total is every row's denominator.
- Each list ends with a Total row (`ClaimLetterListMeta.totalCells`): the Tied and Untied sums of
  the ULBs in that table only, from exact rupees rounded once, so it can differ from a hand-add of
  the rounded rows by a few hundredths of a lakh.
- Preview cache: that heavy part is kept in Redis per `revision` for 5 minutes, as a `meta` key
  (everything but the rows) plus 100-row chunks per list, so opening the letter parses no rows and a
  20-row page parses one chunk. Chunks are written first and live 30s longer than `meta`; concurrent
  misses share one build (per process). Keys expire on their own, and a revision bump starts new ones.
- Letter details and the SFC values (row B) change without a revision bump, so they are merged per
  request, never cached. The .docx and Submit always evaluate fresh. While the State's Entire State SFC
  exemption counts, Row B prints the exemption instead (ADR 0005).
- Annexure condition columns are never hardcoded: one per enabled ULB-bulk criterion
  (`ClaimLetterUlbLevelEligibility.perCriterion`, sorted by `claimEligibility.displayOrder`, headed by
  `claimEligibility.letterColumnLabel`), so adding or removing a criterion is a formjson change. Two
  named exceptions: the 14th FC column prints the unspent amount (`FC_UNSPENT_STATE`), and rows C-I map
  to criterion types through `CLAIM_LETTER_ROW_CRITERIA` (the rows are fixed text; a mapped criterion
  that is not enabled prints "Not applicable").
- Cell text is decided only in `buildAnnexureCell` (`helpers/claim-letter-letter.helpers.ts`), whose
  comment lists the rules. A discretionary exemption prints "Exemption requested" while under MoHUA
  review and "Exempted" once approved (ADR 0005); a new ULB's automatic one prints "Newly Formed ULB". MoHUA's ULB Eligibility page reuses it and
  `ClaimLetterDocumentService.resolveUnspentAmounts`, and only swaps a failed ULB form's "No" for that form's status
  (`mohua/claim-letters/mohua-ulb-eligibility.helpers.ts`).
- Dates the State picks are stored as UTC-midnight ISO strings and printed "07 Oct 2026" with UTC
  getters (fixed month names, no locale); the as-on stamp is IST ("07 Oct 2026, 14:30").
- Each copy prints its own as-on stamp twice: the page 1 note (Row J and the ineligible list) and the annexure's
  `note` above the first list (both lists). The preview's stamp is its cached build, the .docx's its download; the
  MoHUA OM copies only the lists and prints its own footnote.
- Names: each one names the State, FY, installment and batch. `fileBaseName` is
  `CF_TR_2026-27_1-1`, the printed Ref No `CL/TR/2026-27/1-1`, and the .docx, the final PDF download
  and its stored `originalName` `CF_Tripura_Claim-letter-1-1_2026-27`. A letter built in a slot a returned
  letter held adds `-R<n>` to all of them (`1-1-R1`, ADR 0008).

## Letter details

Stored as `letterDetails` on the batch. Fields, labels, validations and required flags all come from
formjson 26 (`meta.letterDetailKeys`, a flat list): only the fields the OM needs are required (row A
a, b and c, row B ATR date; the ATR date is left out while the State's SFC exemption counts, see
`letterQuestionsFor`), and optional fields keep their length / format rules when filled. The
portal edits them inline in the preview, where each slot run carries its key in `field`.

- Row A a) is the installment and year of the State's last claim (`gtcInstallment`, `gtcYear`, TS-1626). Only an
  installment 1 draft, or a letter that already holds them, asks (`asksGtcLastClaim`). A letter submitted without them
  keeps the fixed text (`previousInstallmentLabel`) and stays complete, in its later OM too. So does every letter while
  the two keys are not in formjson 26; add them only after this code is live, since older code requires them with no box.

- A save takes any subset of keys: `DynamicFormValidationService` in draft mode, plus type, option and
  strict-date checks. `evaluate` and `assertComplete` run final-mode validation for Download and
  Submit; no valid key configured means "not configured", which blocks both.
- A change that would remove an uploaded signed letter needs `confirmSignedFileRemoval` (else 409
  `SIGNED_FILE_REMOVAL_NOT_CONFIRMED`); concurrent saves fail on the pinned `letterDetailsUpdatedAt`
  (409 `LETTER_DETAILS_CHANGED`).
- `previous` is the State's latest saved details from another batch, minus the
  `meta.letterDetailSkipPrefill` keys, for the UI's prefill button.
- A key printed in the letter needs an entry in `CLAIM_LETTER_DETAIL_PLACEHOLDERS` and a slot in the
  document service; a key removed from formjson keeps printing its placeholder.

## Final claim letter

The copy that goes to MoHUA: the signed letter followed by `meta.mergeDocuments` (Elected Body, GTC,
Unspent Declaration, ATR), merged with `pdf-lib`.

- Each entry is only `{ label, formId, fileKeys, optional? }`: the document is found through that
  form's enabled `claimEligibility.source`, with the same query the eligibility check runs
  (`common/utils/claim-eligibility-source-query.util.ts`), so a new enclosure is a formjson change. A
  form without an enabled source, or whose source is not `ownerLevel: 'STATE'` with `fields.state`, is
  listed as not included, so another State's or a ULB's file is never merged.
- Cached on the batch as `finalClaimPdf` under a SHA-256 key of the ordered labels and upload paths. A
  re-upload always has a new path, so the key is the change detector; nothing rebuilds otherwise.
  Concurrent requests for the same batch and key share one merge (per process).
- A missing non-`optional` document is in `missingRequired` (read from formjson on every request,
  never stored) and blocks Submit (400 `FINAL_PDF_INCOMPLETE`, naming the document and its form). An
  unreadable one is a 422 naming the form to fix.
- Both GETs need only VIEW_STATE_FORMS; a viewer may trigger a build, since it is only a cache. A
  submitted batch serves its stored copy, with no rebuild.
- Submit sends the key the page showed and gets 409 `FINAL_PDF_OUTDATED` when it is stale, also
  when an older merge replaced the reviewed one after the check (the update filter pins the key). The
  summary's `finalClaimLetterStage` (DRAFT / SUBMITTED / null) tells the UI which copy to show.
- Scanned ink signatures only: a merge breaks a digital signature.

## Invariants worth knowing before you change adjacent code

- At most formjson 26 `meta.maxClaimLetters` (default 3, at most `CLAIM_LETTER_MAX_LETTERS_LIMIT` 10) open letters
  per (state, year, installment), and each ULB locked into one letter; uniqueness is enforced by unique indexes,
  the cap by `allocateBatchNumber` and the schema's `batchNumber` bounds (ADR 0002, ADR 0009).
- Several letters may be drafts or under review at once (ADR 0009). They share the State forms only: an SO return
  that reopens one (SFC, GTC, or a ULB's Elected Body / FC Unspent / Devolution row) returns every other letter at
  15 in the same transaction and clears the drafts' signed letters (`stateFormReturnNotice`); SFC and GTC are
  returnable only at 15. A draft's download and signed upload wait while the State gate fails
  (`assertStateConditionsMet`), and `getDetail` reports it as `blockedReason`.
- A frozen claim version is immutable: `createNewVersion` builds a new parent rather than mutating a
  READY one (ADR 0002, ADR 0003).
- The claimed amount is decided only in `resolveClaimedAmount` (ADR 0006). Switch off (the default):
  the request may omit `claimedAmount`, the server stores the allocation, and a different amount is
  rejected, so every child has `claimedAmount === allocatedAmount` and zero difference. Switch on: the
  request's amount, within the band.
- Money is Rupees with at most 50 paise: `allocatedAmount` is the ULB's Devolution instalment, always
  Total / 2, so it and `claimedAmount` can end in .50 (devolution-formula's
  `docs/adr/0002-installments-derived-as-half-of-total.md`). Multiples of 0.5 add exactly, so
  `helpers/claim-letter-financial.helpers.ts` stays exact with plain arithmetic; the variance band
  cross-multiplies instead of dividing. The letter's amount in words uses `amountToIndianWords`.
  `claimedAmount` on the request may carry 50 paise: with the switch off it must equal the allocation,
  with it on it must be whole Rupees within the band (`resolveClaimedAmount`). Accepting .50 with the
  switch on is still open (that resolver rule and the UI's decimal check).
- Each child's `eligibilitySources` holds one snapshot per ULB condition, all already fetched: each
  `FORM_AND_ROW` source (Elected Body, FC Unspent) as its State-level result plus this ULB's row
  evidence (`rowEvidenceByFormId`), and each ULB-owned form (`perCriterion[].formEvidence`). The
  parent's `stateEligibilitySources` stays form-level (`rowDocumentId` / `rowStatusAtEvaluation`
  null), since no single row applies to a whole State. Every entry stores `exemptionKind`,
  `exemptionId` and `exemptionStatusAtEvaluation`; only an EXEMPTED entry may lack a source document;
  `appliedExemptionIds` is the child's own requests (ADR 0005).
- Exemption notes (`perUlbExemptionNotes`: under review, rejected and now failing, or automatic for a new ULB) feed
  the ULB row badges, and the under-review ones the detail summary's `exemptionUnderReviewUlbCount`; display-only.
- Expiry notes (`perUlbExpiryNotes`, ADR 0012) are display-only too: the picker and saved rows carry `expiryNotes`
  (ENDED or FLAGGED). Only ENDED with `excludeEnded` fails a ULB, through the evaluator, and its reason reads "Elected
  body term ended on <date>". Anything cached from an eligibility check (display cache, preview) adds the IST day
  to its key, so a term ending overnight shows the next morning. Rows the SO already approved (formjson 23
  `rowExpiry.skipRowStatuses`, default 5 and 7) are not checked.
- Submit's checks run before its transaction and are listed in ADR 0003; the update filter also
  pins `signedClaimFile.path`, `letterDetailsUpdatedAt` and `finalClaimPdf.sourceKey` as read. Inside the
  transaction it writes the per-State guard (`touchClaimUndoGuard`, as the SO's approve and return do) and
  re-checks its State forms (`assertStateFormsStillReady`); a lost race is a 409 (`toClaimLetterBusyConflict`).
  The signed-letter upload writes the same way: guard, then the fresh State gate, then the write, which also saves
  the gate's sources as the letter's `stateEligibilitySources`. So an SO return never slips between its gate check
  and its write, and a State form answered with an exemption request after a return can still be signed (ADR 0009).
- Abandon only sets `isAbandoned` (the status stays `IN_PROGRESS`) and releases the locks, so every
  path that acts on a batch checks the flag itself: preview, .docx, signed-file upload and submit
  reply 409 `CLAIM_LETTER_ABANDONED_MESSAGE`, and an abandoned batch frees its place under the cap.
  Users see it as "Discard" (button, messages, the "Discarded" status label);
  code, the `/abandon` route and the `isAbandoned` field keep "abandon".
- An edit never frees a removed ULB before it succeeds: validation first, added locks next, removed
  locks released in the final write's transaction (ADR 0002).
- A create or edit that refuses selected ULBs (400 ineligible or bad amount, 409 locked by another
  claim) sends `code: CLAIM_LETTER_ULBS_REJECTED` and `errors` keyed `ulbSelections.<index>.<field>`,
  so the page marks those rows and offers to drop them. Both validate before taking any lock; the
  400 also names rows another claim locks, so one "Remove" clears both kinds. Each row's `message` is its
  real reason (the failing forms, no allocation, inactive, or "Already in Claim Letter 2-R1 (Under Review by SO).");
  a row both ineligible and locked gets only the letter. The banner counts the refused ULBs once and names at most
  five codes ("2 selected ULBs can't be claimed in the current batch: ...", `refusedUlbsMessage`). Lock owners and
  the 409's codes are read only on these failure paths (`lockedRows`), so a save that succeeds runs no extra query,
  and a failed lookup keeps the original error.
- A create retried with the same `idempotencyKey` returns the batch it built, or 409 while that
  build is still running (ADR 0001); the page reuses the key when it re-sends the same selection.

## Known gaps

- Installment 2 is rejected on every path (`assertInstallmentSupported`).
- `createNewVersion` and `acknowledgeLocks` wait for MoHUA's own final approval and return steps (5 -> 7 / 6;
  ADR 0003, ADR 0007).
- `detectAnomalies` has no route or schedule; it is only callable from code.
