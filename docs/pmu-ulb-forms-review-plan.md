# PMU review for ULB forms: phase-wise implementation plan

## Context
PMU must approve or return each ULB form (AFS 30, PFS 31, Bank/PFMS 33, DUR 36) after the State approves it (8), and only PMU-approved forms can go into a claim letter. Design analysis done 2026-12-15 on a prod dump; the full copy is at `mongodb://127.0.0.1:27018/perfect_prod?replicaSet=rs0`, with transactions working.
Branch `feat/pmu-ulb-forms-review` in both repos, from `origin/main`. Nothing is committed unless the user asks.
**Likely next step (user, 2026-12-15):** SLB may get State verification like the other forms (submit -> 3, State approve/return/undo, then PMU), and the Portal Admin "Return to ULB" would be removed. So everything here is built per formId through one engine. Adding SLB later then means an adapter plus config, not new paths (see "SLB later").

## Decisions
| # | Decision |
|---|---|
| D1 | The State approves 3 -> 8 as today. PMU acts at 8. |
| D2 | PMU approve 8 -> 15. PMU return 8 -> 14, back to the ULB, who resubmits -> 3. PMU undo 15/14 -> 8. SO approve 15 -> 5, SO return 15 -> 16. |
| D3 | SLB is not reviewed now, but nothing is hardcoded to the 4 forms: the forms in review, the claim "waiting" statuses, labels, locks and UI filters all come from a per-formId registry or from config. |
| D19 | A shared **ULB form workflow engine** with per-form adapters. It is used now for every PMU action and for the State undo of AFS/PFS/Bank/DUR. The existing State approve/return code only gets status pinning. |
| D20 | The SO approve/return "waiting" statuses come from config, not code: the form's gate minus 5/7/12, plus the status frozen on the letter (`statusAtEvaluation`). This replaces the hardcoded 8 (and the [8,15] transition set). |
| D4 | ULB and State users see 15 as "Under Review by MoHUA" and 14 as "Returned by MoHUA", never "PMU". PMU and MoHUA screens show the real names. |
| D5 | State undo only at 8. Once PMU has acted, PMU must undo first. |
| D7 | Claim gate for 30/31/33/36 becomes [15,5,7]. D8: no status migration; 12,264 forms at 8 wait for PMU. D9: UP's forms at 5 stay. |
| D10 | Per-form worklist. D13: bulk **approve** only, with ticked rows or "select all matching". Returns are one at a time. |
| D11 | AFS/PFS: PMU decides the whole section. On a return it picks the required documents to re-open; the others stay approved. |
| D12 | PMU approve allowed even while the ULB is in a draft letter. PMU undo and State undo are refused while the ULB is in **any** letter. D14: PMU return is refused while the ULB is in a **submitted** letter. |
| D15 | A PMU return emails the ULB only, with a new template that says "Returned by MoHUA". |
| D16 | Safety switch: PMU actions on a form are refused (409 "PMU review not switched on") until that form's claim gate includes 15. |
| D17 | UI: the worklist is styled like `/review-state-submissions`, with a feature-local table that adds selection. The review page follows the State's ULB review page (`annual-account-review`). Both are new PMU components: the reference pages and shared components are not edited. |
| D18 | Also fix: (1) Bank submit has no status gate; (2) AFS/PFS submit has no ULB access check (disabled in `ba8b0038`; restore ULB scope + own ULB, without the permission check); (3) DUR Re-upload stays locked after a return (2 prod forms at 16). |

## Safety model (every phase follows these rules)
- **S1 Status-pinned writes.** Every status write filters on the status it read, `{_id, <statusField>: read}`. If it matches nothing, return 409 "This form changed while you were working. Reload and try again." Never 403, because a 403 logs the frontend out.
- **S2 One transaction per PMU action.** Use `runInTransaction` (`common/utils/run-in-transaction.ts`). Re-read the form with the session, check the status, run the guards, do the pinned write, and write the log rows, all inside it. A Mongo write conflict becomes 409 (`isMongoWriteConflict`, `common/utils/xvi-fc-concurrent-write.util.ts`).
- **S3 Claim locks.** Return, undo and State undo call `PmuUndoEligibilityService.touchClaimUndoGuard(state, year)` first (`common/services/pmu-undo-eligibility.service.ts`). Then they look up this ULB's locks, `{state, year, ulbId}`, in the transaction, as `ulb/slb/services/slb-admin-action.adapter.ts` `getBlockReason` does. Bank ONCE_EVER looks up `{state, ulbId}` across all years. Any lockState counts.
  - The claim side is already safe. Lock inserts touch the same guard, and `assertNoDrift` (`claim-letter-assembly.service.ts`) re-checks the ULB's eligibility after the locks commit.
- **S4 Gate switch (D16).** Read through `FormJsonService`, the cached formjson for (formId, year).
- **S5 After commit only.** Emails and cache clears are not awaited and never throw.
- **S6 Undo restores what it changed.** The PMU return saves the picked documents' previous `stateDecision` in `pmuDecision.previousDocDecisions`, and undo writes them back.
- **S7 No PMU name for ULB/State users.** Stored labels and the ULB/State API responses use the masked wording (D4). Responses to ULB and State users drop the decision record's name and role; PMU and MoHUA responses keep them.

## Race matrix (each resolved by S1-S3)
| Concurrent pair | Result |
|---|---|
| State undo vs PMU approve or return (both from 8) | Both writes are pinned to 8, so one wins and the other gets 409. |
| PMU approve/return vs SO approve of a letter submitted before go-live (form at 8) | The SO accepts the frozen `statusAtEvaluation` (8) or the gate statuses (15) (D20). If the SO goes first, the PMU write gets 409. If PMU approves first, the SO moves 15 -> 5. A return is refused (D14), and both sides touch the guard. |
| PMU undo vs claim create or edit (lock insert) | The guard document conflicts, so one aborts. An undo that commits first is caught by `assertNoDrift`; an undo that comes later sees the lock. |
| PMU undo vs SO return (locks deleted, 15 -> 16) | Both touch the guard. Afterwards the status is 16, so the undo is refused. |
| ULB upload, remove or submit vs PMU undo of 14 | The ULB writes are pinned to editable statuses and the undo is pinned to `{status 14, updatedAt: read}`, so one gets 409. |
| Bank resubmit vs PMU undo of 14 | Both are pinned to 14, so one wins. |
| Two PMU clicks, or bulk approve vs a single action | Pinned writes. The second click gets 409; bulk reports the form as "skipped". |
| PMU undo of 14 vs an exemption filing or approval (30/31) | The undo refuses while a request is pending or approved. A request filed after the undo is stopped by MoHUA's existing re-check at approve (`assertSectionStillEligible`; request-exemption ADR 0002). |

## Database cases
- **TS draft letter (125 ULBs; 242 AA, 125 Bank, 125 DUR forms at 8):** PMU can approve them (D12). The draft can't be downloaded or submitted until they are at 15. Undo stays blocked while the draft holds them.
- **Letters submitted before go-live with ULB forms at 8:** none exist today. Any such letter still passes, because the SO accepts the status frozen on the letter (D20). Nothing to clean up later.
- **UP's forms at 5 (34 ULBs):** never touched. 5 and 7 are not undoable.
- **Bank ONCE_EVER (68 records, all 2026-27):** worklist rows by ULB whatever the year (as the State list does). Locks are looked up across all years.
- **AFS/PFS:** two section documents per ULB. Logs use the audited anchor's id (the claim-letter writer already does this). The optional notes-to-accounts files (1,323 undecided at 8) can't be picked for a return.
- **Exemption stubs (12):** not in the worklist; PMU never writes them. Inactive or ineligible ULBs are left out of the worklist, as in the State lists (0 such ULBs have a form at 8 today).
- **Labels:** checked consistent (AA text = id; Bank/DUR labels match). `state` on every form matches its ULB (verified on 19,900 documents); no duplicate sections or bank records.
- **Schema enums are not enforced on `updateOne`,** but log `create()` and Bank's `runValidators` path are, so every enum gets 14/15 added.
- **The claim-letter writer uses the raw driver,** so `ANNUAL_ACCOUNT_STATUS_TEXT` must map 14 and 15, or it would write `form_status: null`.

## Phase 0: groundwork and gap fixes (API; nothing changes until PMU acts)
1. **Enums and types**
   - `schemas/xvi-fc/annual-account.schema.ts`: `AnnualAccountFormStatus` + `FORM_STATUS_ID` add `RETURNED_BY_PMU` (14) and `UNDER_REVIEW_BY_SO` (15). This also fixes the `?? 2` fallback at `annual_accounts.service.ts:1144` and the list `countKeys`.
   - `dur.schema.ts` and `ulb/xvi-fc-bank-account.schema.ts`: add 14 and 15.
   - The 3 log schemas: `toStatus` + 14/15, `actorStage` + `'PMU'`, plus their types.
   - The 3 list query DTOs: status lists + 14/15.
   - A new `pmuDecision` field (DecisionInfo + `docIds?` + `previousDocDecisions?`) on the AA section, Bank and DUR.
2. **Transitions** (`common/utils/form-status-transitions.ts`): 8 adds 15 and 14; 15 adds 8; 14 adds 8 and 3 (14 -> 2 already exists).
3. **Pinned writes (S1) on existing paths:**
   - AA: `decideSection` (`{form_status_id:3}`), `undoSectionApproval` (8), `submitSection` (the status read).
   - AA `upsertDocumentSlot`: the IN_PROGRESS flip becomes `{_id, form_status_id: {$in: ULB_EDITABLE}}`, and the slot compare-and-set adds the same status condition. Same for `removeDocument`.
   - Bank: decide (3), undo (8), and submit (see 5).
   - DUR: `decideDur` (3), `undoDurApproval` (8), `submitToState` (status read), and the `confirmUpload` slot write adds `currentFormStatus ∈ editable`.
4. **State undo safety (D12, D19):** the AA/Bank/DUR undo endpoints keep their routes and access checks, but their write moves onto the engine's `stateUndo` path (Phase 1): transaction, guard, lock check, pinned write, both log rows. A lock gives 409 naming the letter.
   - **New shared `UlbClaimLockService`** (`common/services/`): `findBlockingLetters(state, year | 'ANY', ulbId, session)` -> letters + "draft or submitted" + message. Lifted from `slb-admin-action.adapter.ts` `getBlockReason`; the SLB adapter now calls it, with the same messages.
   - The State review GETs report `canUndoApproval` false, with a reason, when the ULB is locked.
   - Phase 0.4 is built after the Phase 1 engine core.
5. **D18 fixes:**
   - (1) Bank submit is allowed only with no record, or at 1/2/4/6/14/16, pinned on the status read. A duplicate key becomes 409.
   - (2) AA `submitSection`: ULB scope + own ULB, the narrowed `validateSubmitAccess` without `FINAL_SUBMIT_TO_STATE_DMA`. Note this in the commit message, since `ba8b0038` disabled the check.
   - (3) The DUR fix is in the UI (Phase 5.4); backend `DUR_RETURNED_STATUSES` adds 14.
6. **Indexes** (schema `index()` and Compass):
   - AA `{design_year, sectionType, form_status_id, state}`
   - DUR `{design_year, currentFormStatus, state}`
   - Bank `{currentFormStatus, state}`

## Phase 1: workflow engine + PMU core (API)
- **Engine** in `src/module/xvi-fc/common/ulb-form-workflow/`, shared by the PMU module, the State undo endpoints and SLB later:
  - **`UlbFormWorkflowAdapter` interface (one per formId):**
    - `formId`, `label`, `collection`/model
    - `statusField`, plus `buildStatusSet(status, audience)` for AA's text + id, or Bank/DUR's masked label
    - `yearScope`: `PER_YEAR` / `ONCE_EVER`, which drives the lock lookup and the worklist join
    - `findRecord(id | {ulb, year}, session)` -> `{id, ulbId, stateId, yearId, status, updatedAt, docs?}`
    - `writeLog(entries, session)`, using the log collection and id field (AA: the audited anchor id)
    - `documents`: `'none'` | `{ pickable: requiredDocIds }`, with `buildReturnDocSet` / `buildRestoreDocSet` hooks
    - `buildStateUndoSet` (AA also clears every document's `stateDecision` and resets `declaredAt`)
  - **Registry:** `ULB_FORM_WORKFLOW_ADAPTERS` (Nest multi-provider token, like `ADMIN_FORM_ACTION_ADAPTERS` in `common/admin-workflow/admin-workflow.types.ts`). Adapters live with their forms: `ulb/annual_accounts/` (two instances: 30 audited, 31 unaudited), `ulb/bank-account/` (33), `ulb/dur/` (36). The SLB adapter (32) is added later.
  - **Transition table** keyed by action. Nothing in it is form-specific:
    - `stateApprove` 3->8, `stateReturn` 3->4 (built now and unit-tested; used only by SLB later, while AA/Bank/DUR keep their own decide code)
    - `stateUndo` 8->3
    - `pmuApprove` 8->15, `pmuReturn` 8->14, `pmuUndo` 15|14->8
    - Each action carries its guards: lock rule (none / submitted / any), switch check, "own latest decision" check, "edited since" check, exemption check.
  - **`run(action, adapter, target, input, actor)`:** S1-S3 in one transaction, logs included. It returns what to do after commit (email, cache clear).
  - **`runBulk(action, adapter, ids | selectAllMatching)`:** chunked (see below).
- **`UlbFormPmuService`** in a new `src/module/xvi-fc/pmu/ulb-forms/` module. It does access + switch + input validation, then calls the engine (S1-S7):
  - **approve:** access (`assertPmuReviewerAccess` + `APPROVE_STATE_SUBMISSIONS_PMU`) -> switch -> transaction: re-read, status 8, pinned write -> 15 + `pmuDecision` APPROVED, log row (actorStage PMU, action APPROVED). No guard, because an approval never hurts a letter.
  - **return:**
    - checks: remark required (10-500 characters); AFS/PFS `docIds` non-empty and within the required documents (`resolveRequiredDocIds`)
    - transaction: re-read, status 8, guard, submitted-letter lock -> 409 (D14)
    - pinned write -> 14 + `pmuDecision` RETURNED (note, docIds, previousDocDecisions); AA `documents.$[p].stateDecision` = the PMU decision for the picked documents only
    - log row with the per-document breakdown
    - after commit: email the ULB through a new `FormReturnedNotificationService` method and template (`ulb-form-returned-by-mohua`, seeded on boot like the others)
  - **undo:**
    - status in [15,14] (`PMU_UNDOABLE_STATUSES`)
    - the form's latest log row is PMU's own decision to the current status
    - transaction: guard, then **any** lock for the ULB -> 409
    - at 14:
      - pin `updatedAt` as read, and no document uploaded after `pmuDecision.decidedAt`
      - AFS/PFS: refuse while an exemption request is pending or approved (`ExemptionResolverService.resolveDiscretionary`)
    - pinned write -> 8: restore the picked documents' `stateDecision`, clear `pmuDecision`, label "Approved by State"
    - two log rows, 15|14 -> 10 -> 8, stamped 1 ms apart (as `StateFormPmuReviewHelper.writeUndoHistory` does)
  - **after commit (all three):** `clearMohuaUlbEligibilityCache(state, year)` (`mohua/claim-letters/mohua-ulb-eligibility.cache.ts`). The same clear runs after a State undo.
- **Bulk approve:**
  - The body takes `items[]` (at most 1,000) **or** `selectAllMatching {yearId, formId, stateId?, search?}` + `excludeIds[]`, never both, the same mode check as `PmuRowReviewHelper` / `assertExactlyOneSelectionMode`.
  - The server resolves the ids itself, at 8 only.
  - Each chunk of 200 runs in one transaction: `find {_id ∈ chunk, status 8}` -> `updateMany` with the same filter -> `insertMany` log rows for exactly those documents, all sharing one `batchId` (the log schemas already have a sparse `batchId` index).
  - A write conflict retries the chunk once, otherwise the chunk is reported.
  - At most 5,000 per request; the response gives `{approved, skipped, remaining}`.
  - Re-running is safe: forms that already left 8 are not touched.
  - Add `@Throttle` on the route.

## Phase 2: PMU endpoints (API)
- **Routes** under `xvi-fc/pmu/ulb-forms`; GETs need `REVIEW_STATE_SUBMISSIONS_PMU`, POSTs need `APPROVE_STATE_SUBMISSIONS_PMU`:
  - `GET forms/:yearId` -> the forms in PMU review: registered adapter **and** gate includes 15, with labels. It drives the UI's Form filter and tabs, so SLB later shows up with no UI change.
  - `GET worklist/:yearId`
    - query: `formId, stateId?, status? (default 8), search?, sortBy, sortDir, page, limit`
    - rows: form, ULB name and code, State, status with PMU wording, State-approved date, PMU decision date, letter (batch, submitted?)
    - `summary`: pending (8), approved (15), returned (14), with MoHUA (5/7), total
    - the query starts from the form collection on the new index and joins `ulbs` for active, eligible ULBs; the summary is one `$group`
  - `GET ulb/:ulbId/:yearId`: everything the review page needs for AFS/PFS/PFMS/DUR (+ SLB read-only):
    - documents with download URLs, the same way the State review gets them
    - State decisions
    - `pmuDecision`
    - permissions `canApprove`/`canReturn`/`canUndo` with `blockedReason` (switch, lock, exemption, status)
  - `POST :formId/:id/approve|return|undo` with body `expectedStatus` (+ remark, docIds), and `POST bulk-approve`
- **Logs:** widen the Bank and DUR log viewers (`assertCanViewBankAccountFormLogs`, DUR 1098-1124) to PMU and MoHUA/DoE read. AA logs already allow it.
- **Masking:** the State and ULB log GETs show a PMU row as "MOHUA" and drop the decider's name and role.

## Phase 3: ULB and State behaviour at 14 and 15 (API)
- **`ULB_EDITABLE_STATUSES` + 14** (`common/utils/xvi-fc-form-status-access.util.ts`). This opens AA upload/remove/submit/manual review, DUR upload/retry/submit and Bank resubmit at 14. Exemption filing and approval at 14 become possible, as at 4/16; accepted.
- **AA at 14:** the first upload flips 14 -> 2, and only the picked documents can be re-uploaded. Submit goes -> 3 and clears `pmuDecision` (the log keeps it).
- **DUR:** stays at 14 while documents are re-uploaded; submit goes -> 3.
- **Bank:** resubmit goes -> 3.
- **Responses:**
  - ULB/State GETs return `returnInfo` at 14: the note, actor "MoHUA", the date and the docIds.
  - Bank/DUR store the masked `currentFormStatusLabel` through a new helper, `getUlbAudienceStatusLabel(formId, status, audience)`. It checks a form's configured labels first (`AdminWorkflowConfigService.getStatusLabelResolver`, which SLB already uses), so SLB later keeps its own wording.
  - The AA text keys go to the UI as they are.

## Phase 4: claim letter and other readers (API)
- **`state/claim-letter/services/form-status/claim-letter-form-status.service.ts` (D20):**
  - ULB targets (`ulbForm`, `annualAccountForm`, SLB included) lose the hardcoded `fromStatus: 8`.
    - **Waiting statuses** = that form's enabled gate `acceptedFormStatuses` minus {5,7,12}, read through the `findEnabledClaimEligibilitySources` call `findWaitingUlbForms` already makes.
    - The evidence guard (`countChanged`) accepts the waiting set ∪ that source's frozen `statusAtEvaluation` ∪ {5,7}.
    - The move and return writes filter on the same set.
  - Today this gives AA/Bank/DUR [15] (letters from before go-live keep their frozen 8) and SLB [8]. When SLB is switched later, it follows its own gate.
  - SO approve 15 -> 5 and SO return 15 -> 16 (AA approved documents RETURNED, as today).
  - The State forms keep `fromStatus` 15 (unchanged).
- **Ineligibility reasons:**
  - the State's ULB picker / `ineligibleReasonDetail`: a form at 8 -> "Under review by MoHUA", at 14 -> "Returned by MoHUA"
  - MoHUA ULB Eligibility `LIVE_STATUS_LABELS` (`mohua-ulb-eligibility.helpers.ts`): 8 -> "Awaiting PMU review", 14 -> "Returned by PMU"
- **Weekly summary** `readyForClaim` 8 -> 15 (`common/reminders/weekly-state-summary.service.ts:275`). No template change.
- **Unchanged on purpose:** MoHUA "submitted" set (14 drops the tick, like 4), State dashboard (the user chose not to fix this), State notifications, the review digest.

## Phase 5: UI (`cityfinance-ng-ui-v2/src/app/features/xvi-fc-module/`)
1. **Worklist** `pmu-module/review-ulb-submissions/`, copying the layout of `pmu-module/review-state-submissions/`:
   - title, filter fieldset (Form, State autocomplete, Form Status defaulting to "Pending PMU review", ULB search, reset)
   - the Form options come from `GET forms/:yearId`, so nothing per form is hardcoded
   - `app-status-summary-cards`, reused as it is, with a local card builder
   - a **local table** copying `shared/review-worklist` markup and SCSS, plus a checkbox column (rows at 8 only), a selection bar, a "Select all N matching" banner, and "Approve selected / Approve all matching" with a count confirm and an approved/skipped result
   - server paging and sorting; filters kept in query params on Review
2. **Review page** `pmu-module/ulb-form-review/` (route `review-ulb-submissions/:ulbId/:yearId?form=`), following `state-module/ulb-submissions/annual-account-review/` layout and SCSS (copied, not edited):
   - header and section tabs (AFS, PFS, PFMS, DUR, SLB read-only); document cards with preview, download and the State's decision (read-only); the PFMS details panel; the history panel with PMU wording
   - one small tab component per form type for the content. The **action bar is generic**: it is driven only by the API's per-form `permissions`, `blockedReason` and `documents.pickable`. So when SLB gets PMU review later, its tab, which is read-only today, gets the bar with no new action code.
   - bottom bar with Approve / Return / Undo:
     - the Return dialog has a remark and, on AFS/PFS, document checkboxes
     - Undo comes from `permissions.canUndo`, with `blockedReason` shown as a tooltip
   - reuse `shared/review-acknowledgment` and `shared/status-history` as they are
   - a 409 shows a snackbar and reloads
3. **Routing:** `pmu-module.routes.ts` routes with `menuGroup: 'review-ulb-submissions'`, plus a spec update and a `pmu-ulb-forms.service.ts` + models.
4. **ULB screens:**
   - `upload-documents` (types, editable + `RETURNED_BY_PMU`, banner at 15, `returnNotice` at 14 "Returned by MoHUA", document chips not saying "your state" for a PMU return)
   - `xvi-fc-bank-account` (models, editable/returned + 14, banner at 15)
   - `dur` (editable/returned + 14, banner at 15, **D18-3**: at 14/16 `latestDecision` takes the returning decision, so Re-upload shows)
   - `ulb-forms` hub `CONDITION_STATUS_DISPLAY` 14/15
   - `ulb-notification.service` 14/15
5. **State screens:**
   - `ulb-submissions` models, service, utils and component: 14 "Returned by MoHUA" (returned bucket), 15 "Under Review by MoHUA", the maps, badges and `EMPTY_COUNTS`
   - `annual-account-review`: **functional changes only**: the badge at 14, the MoHUA remark at 14, PMU history rows labelled MoHUA, and new confirm-dialog wording for undo
6. **Admin and MoHUA:**
   - `admin-status.util` adds 15 to the review group, and the history title gets a PMU branch
   - the `mohua-module/ulb-detail` `approvalOf` reads `pmuDecision`
7. **Check:** `git diff --stat` must show no change to `review-state-submissions`, `shared/review-worklist`, `shared/status-summary-cards` or `shared/review-acknowledgment`.

## Phase 6: config, data and deploy (Compass queries, each with backup `$out`, preview, apply, check and rollback)
1. **Before deploy:**
   - Check that no letter at 15 holds ULB forms at 8. The indexes are built on deploy (autoIndex, none unique).
   - Check that every form's `state` matches its ULB's State. Fix mismatches by query: otherwise the form is listed under the wrong State and takes the wrong State's guard.
   - Check that the active `MOHUA_PMU` users exist, with PMU scope and the approve permission. Without them nobody can approve, and claims stop.
   - The "Returned by MoHUA" email template needs no step: `RemindersModule` seeds it on boot.
2. **Deploy:** the API and UI together.
3. **`xvifc_action_gates`:** add 14 to the ULB upload/reupload/retry/delete `statusIds`. Match on the action, not `_id`, so rows added since are covered.
4. **Side menu:** the PMU row "Review ULB Submissions", featureKey `review-ulb-submissions`, with dev's `_id`. Insert it if prod doesn't have it. Then `DELETE xvi-fc/admin/cache/side-menu`.
5. **Switch on (D16):** set the formjsons for 30/31/33/36 to `acceptedFormStatuses` [15,5,7] with ruleVersion +1, through admin `PATCH /form-json/:id` (clears the cache) or Compass followed by `DELETE xvi-fc/admin/cache/form-json`. Tell the States that existing approvals need MoHUA review.
6. **Rollback:**
   - Gate: go to [8,15,5,7], not back to [5,7,8], so forms already at 15 stay claimable.
   - Code: fix forward once PMU has acted. The emergency Compass script moves 15/14 -> 8, restores the AA documents from `previousDocDecisions`, and logs it.
7. **New year (e.g. 2027-28):** create the 30/31/33/36 formjsons with `acceptedFormStatuses` [15,5,7]. With [8,5,7], PMU review is off for that year, and forms at 8 go straight to claims.

## Phase 7: tests and verification
- **Unit tests (API):**
  - transitions and access utils
  - approve/return/undo for each guard: switch off, wrong status, draft or submitted lock, exemption, edited since return, not PMU's decision
  - bulk: chunks, skips, mode check, cap
  - pinned 409s in AA, Bank and DUR
  - claim-letter waiting statuses from the gate + frozen `statusAtEvaluation` (a letter with a frozen 8, a new letter at 15, SLB at 8) and SO return from 15
  - engine: each action's guards through one fake adapter, so the SLB adapter later only needs its own adapter tests
  - label masking; the log enums accept 14, 15 and PMU
  - `npx jest src/module/xvi-fc`
- **Race scripts on local rs0** (concurrent requests): every row of the race matrix, with each pair started together 20 times. Expect exactly one success and a consistent final state, with logs matching the status.
- **End to end on local rs0 with prod data:**
  - The State approves, then undoes, re-approves, and PMU approves (15); the State undo is refused.
  - PMU undoes (back to 8), then returns AFS with 2 documents picked; only those re-open. The ULB re-uploads and submits (3), and the State approves again.
  - TS: the draft's submit is refused at 8. Bulk-approve the 125 ULBs ("select all matching", State = TS), then submit, SO approve (15 -> 5), and SO return (-> 16).
  - The 2 DUR forms at 16 now show Re-upload.
- **UI:**
  - `npx ng test` for the specs listed by the sweep
  - a manual pass of the worklist and review page against `/review-state-submissions` and the State review page
- **Docs (short and crisp, one screen each):**
  - **ADRs:**
    - `common/ulb-form-workflow/docs/adr/0001-ulb-form-workflow-engine.md`: adapters + transition table, the safety model S1-S7, why State approve/return stay on their own code for now
    - `pmu/ulb-forms/docs/adr/0001-pmu-review-of-ulb-forms.md`: 8 -> 15/14, why 15 and not 5, lock rules D12/D14, the gate switch D16, no migration D8
    - `state/claim-letter/docs/adr/0011-waiting-statuses-from-config.md`: D20
  - **CLAUDE.md:**
    - new short `common/ulb-form-workflow/CLAUDE.md` and `pmu/ulb-forms/CLAUDE.md`
    - one-line updates to the root `CLAUDE.md` (PMU entry), `common/services/CLAUDE.md` (PMU section), `state/claim-letter/CLAUDE.md`, `mohua/claim-letters/CLAUDE.md` (PMU clears the cache) and `ulb/slb/CLAUDE.md` (lock helper)
    - the UI `CLAUDE.md` pmu-module line

## Conventions (user, 2026-12-15)
- Comments only where the code isn't self-explanatory (a non-obvious rule, a race, a "why"). Never one per method for the sake of it. When needed, keep it short and on point (memory: code standards: hyphens not em dashes, O(1)-first, no queries in loops).
- An ADR for every real decision (above); docs short, crisp, no repetition between ADR and CLAUDE.md (CLAUDE.md links to the ADR).

## SLB later (what remains when the user asks)
1. Write the SLB adapter (`ulb/slb/`), the `documents: 'none'` case like Bank, and register it.
2. SLB submit -> 3 instead of 8 (one line in `slb.service.ts` `finalSubmit`). Expose the State's approve/return/undo for SLB through the engine's `stateApprove`/`stateReturn`/`stateUndo`.
3. Config:
   - remove the `formjsons.adminWorkflow` actions for 32 (admin return is config-only, admin/form-actions ADR 0001)
   - SLB gate [15,5,7]
   - action gates for SLB
4. UI: the SLB tab already exists in both review pages; it gets the generic bar from the permissions. The State page gets the same bar for SLB.
5. SLBs already at 8: the same decision as D8 (wait for PMU), unless decided otherwise then.

## Working order
1. Save this plan as `cf-nest-api-v2/docs/pmu-ulb-forms-review-plan.md` on the branch.
2. Build the API in this order: Phase 0 (items 1-3, 5, 6), the Phase 1 engine, Phase 0.4 (State undo on the engine), then Phases 1 (PMU), 2, 3 and 4, with tests. Then Phase 5 (UI), then the Phase 6 Compass queries as files in `Desktop\pmu-ulb-forms-rollout`.
3. Report after the API phases and after the UI phase. Nothing is committed or pushed unless the user asks.
