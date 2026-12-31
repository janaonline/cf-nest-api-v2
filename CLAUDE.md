# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Development
npm run start:dev        # Watch mode dev server
npm run build            # Compile TypeScript

# Testing
npm test                 # Unit tests (*.spec.ts)
npm run test:watch       # Unit tests in watch mode
npm run test:cov         # Unit tests with coverage
npm run test:e2e         # E2E tests (test/*.e2e-spec.ts)

# Run a single test file
npx jest src/module/auth/auth.service.spec.ts

# Code quality
npm run lint             # ESLint with auto-fix
npm run format           # Prettier format

# xvi-fc one-off scripts
npm run migrate:xvifc-in-progress-since  # Backfill inProgressSince on pre-existing IN_PROGRESS annual
                                          # accounts (scripts/backfill-annual-account-in-progress-since.ts) —
                                          # safe/re-runnable, only touches records still missing the field
npm run migrate:xvifc-upload-block-24h   # TS-933: shortens already-active 7-day upload blocks to 24h from the
                                          # 3rd failed attempt (Annual Accounts + DUR; scripts/shorten-upload-block-to-24h.ts).
                                          # Re-runnable; `-- --dry-run` counts without writing
npm run migrate:xvifc-slb-state            # Backfills the new required `state` on existing xvifc_slb_forms docs from
                                          # their ULB (scripts/backfill-slb-state.ts). Re-runnable; `-- --dry-run` counts
                                          # and lists unresolvable (orphan) docs without writing
npm run migrate:pmu-role-rename           # One-off: renames role XVIFC_PMU -> MOHUA_PMU in users + sidemenus
                                          # (scripts/migrate-pmu-role-rename.ts). Re-runnable; `-- --dry-run` counts.
                                          # Afterwards clear the side-menu cache (both role keys); PMU users must log in again
npm run migrate:xvifc-so-claim-statuses   # SO review stage: sets claimEligibility.acceptedFormStatuses to [15,5,7] on the five State
                                          # forms (22/23/24/25/35), adds 15 to rowAcceptedFormStatuses on 23/25, and fixes SLB (32) to
                                          # [8,5,7] (scripts/update-xvifc-claim-eligibility-statuses-for-so.ts). Re-runnable; then clears
                                          # the no-TTL FormJson cache (`formJson:<NODE_ENV>:*`). `-- --dry-run` reports only,
                                          # `-- --no-cache-clear` skips the cache step
npm run migrate:xvifc-so-action-gates     # Adds 16 (RETURNED_BY_SO) next to 4 in the ULB document gates of `xvifc_action_gates`
                                          # (upload/reupload/retry/delete), so a form the SO returned shows the same buttons as one
                                          # the State returned (scripts/add-xvifc-returned-by-so-action-gates.ts). Re-runnable;
                                          # `-- --dry-run` lists only. No cache to clear
npm run migrate:xvifc-rejection-remarks   # Renames the 5 State forms' return reason to `rejectionRemarks` (SFC, Elected Body,
                                          # Devolution, FC Unspent, GTC): moves `pmuRemarks` and, on Devolution/FC Unspent,
                                          # `mohuaRemarks` into it, then unsets both (scripts/migrate-xvifc-rejection-remarks.ts).
                                          # Run it with the deploy that renames the field. Re-runnable; `-- --dry-run` counts only
npm run migrate:xvifc-pfms-agency-fields  # TS-1442: adds Agency Unique ID / Agency Name / SLS Code mapped to at the top of every active
                                          # Bank Account (PFMS) formjson 33 (left column; IFSC/account fields move to the right column),
                                          # from PFMS_AGENCY_FIELDS (scripts/add-xvifc-pfms-agency-fields.ts). Re-runnable; `-- --dry-run`
                                          # reports only; clears the no-TTL FormJson cache unless `-- --no-cache-clear`
npm run seed:xvifc-pmu-doe-menu           # Gives the MOHUA_PMU and DOE roles their sidebar rows (Overview, Profile > People
                                          # and Roles, Support) for every MoHUA menu year (scripts/seed-xvifc-pmu-doe-menu.ts).
                                          # Idempotent; `-- --dry-run` reports, `-- --year <id>` limits to one year. The side
                                          # menu is cached with no TTL, so afterwards run DELETE xvi-fc/admin/cache/side-menu.
                                          # Run it only once the UI with the matching routes is deployed
npm run seed:xvifc-mohua-claims-menu      # Adds a "Grant Management" group (after Profile) with "Claims & Submissions" to the MoHUA sidebar for every MoHUA
                                          # menu year (scripts/seed-xvifc-mohua-claims-menu.ts). Idempotent; `-- --dry-run` reports,
                                          # `-- --year <id>` limits to one year. Clear the no-TTL side-menu cache afterwards
                                          # (DELETE xvi-fc/admin/cache/side-menu) and run it only once the UI route is deployed.
                                          # `-- --role MOHUA_PMU` adds the same row to the PMU sidebar (read-only page)
npm run migrate:cop-practitioner-email-index # Builds the `practitioner_email_unique` partial unique index on users (no two
                                          # non-deleted PRACTITIONER users share an email; scripts/create-practitioner-email-index.ts).
                                          # Prints the MongoDB version and existing email indexes, refuses if practitioners already
                                          # share an email, and exits non-zero if MongoDB rejects the index (e.g. IndexOptionsConflict
                                          # before 5.0 when another { email: 1 } index exists). Run once per environment; re-runnable;
                                          # `-- --dry-run` reports only. Without it, registration's per-email Redis lock only covers
                                          # saves that finish within 30 s, so duplicate practitioner emails are possible
npm run migrate:cop-delete-legacy-practitioners # Hard-deletes the TS-1457 (first CoP form) test registrations on dev/staging:
                                          # PRACTITIONER users with no `practitionerProfile.stage`, never an APPROVED one
                                          # (scripts/delete-legacy-cop-practitioners.ts). TS-1457 never reached production. Reports by
                                          # default; `-- --apply` deletes. Hard, because the unique `mobile` index also covers deleted users
npm run seed:xvifc-mohua-om-menu          # Adds an "OM Generation" group (after Grant Management) with "Generate OM" and "OM Generation
                                          # History" to the MoHUA sidebar for every MoHUA menu year (scripts/seed-xvifc-mohua-om-menu.ts).
                                          # Idempotent; `-- --dry-run` reports, `-- --year <id>` limits to one year. Clear the no-TTL
                                          # side-menu cache afterwards and run it only once the UI routes are deployed.
                                          # `-- --role MOHUA_PMU` adds only "OM Generation History" to the PMU sidebar (read-only)
npm run seed:xvifc-admin-document-exemptions-menu # Adds "Document Exemptions" (TS-1398) to the end of the ADMIN sidebar for every ADMIN menu year
                                          # (scripts/seed-xvifc-admin-document-exemptions-menu.ts). Idempotent; `-- --dry-run` reports,
                                          # `-- --year <id>` limits to one year. Clear the no-TTL side-menu cache afterwards and run it only
                                          # once the UI route is deployed
npm run hash:admin-pin                    # Prints ADMIN_ACTION_PIN_HASH (bcrypt) for the admin security PIN (scripts/hash-admin-pin.ts). The PIN
                                          # is typed at a hidden prompt (or piped in), never passed as an argument, so it stays out of shell
                                          # history. Paste the hash into that server's .env and restart; the PIN itself is never stored
```

## Architecture

### Module Layout

```
src/
├── module/auth/         # JWT auth, OTP, login, refresh token rotation
├── module/ulb-eligibility/ # Shared, grant-cycle-parameterized ULB eligibility service (e.g. Cantonment
│                        # Board exclusion from 'XVIFC') — consumed by both module/auth (login-time gate)
│                        # and module/xvi-fc (write-path guards, list/template/count filters). Its
│                        # ineligible-UlbType-id cache is Redis-backed (RedisService) and purely
│                        # event-driven — no TTL — cleared only by admin/ulb-types's CRUD (below). A Redis
│                        # error is logged and the answer comes from MongoDB, so an outage doesn't block login.
│                        # `ulb-eligibility.constants.ts` holds the user-facing ineligibility message
│                        # every call site throws — do not retype the literal string; the frontend
│                        # (login.component.ts) matches on it verbatim to redirect instead of showing
│                        # an inline error, so changing it means updating both sides together
├── module/xvi-fc/       # 16th Finance Commission forms (state/ULB/MoHUA roles)
│   ├── ulb/             # annual_accounts (OCR via ANNUAL_ACCOUNT_PROCESSING_QUEUE), bank-account, unspent-balance-disclosure
│   │                    # State-wise document exemptions (TS-1398): a formjson 30/31 `data[]` entry may carry `exemptStateIds`; ULBs of
│   │                    # those States are not asked for that document that year — it cannot be uploaded (409), is never required to submit
│   │                    # or approve, and `upload-config?ulbId=` sends it as `exempted: true` (other States' lists never sent). ADMIN sets it via
│   │                    # GET/PUT xvi-fc/admin/document-exemptions/:yearId/:formId[/:docKey] (positional $set, clears that formjson cache).
│   │                    # Adding needs MoHUA's approval letter (PDF, 5 MB, uploaded via POST file/signed-url), stored per State in
│   │                    # `exemptStateLetters` and removed with the exemption; GET returns it as a signed link, never to ULB/State
│   │                    # Rule lives in ulb/annual_accounts/annual-account-doc-exemption.util.ts. Each PUT adds/removes ONE State
│   │                    # ($addToSet/$pull) so concurrent admins never overwrite each other; a raw PATCH form-json/:id keeps
│   │                    # stored exemptStateIds for entries that omit the field. Copying a formjson to start a new year copies
│   │                    # its exemptions too — review them on the Document Exemptions page for the new year
│   │                    # Bank Account (PFMS, formId 33) also stores the PFMS agency details (TS-1442): agencyUniqueId / slsCode (saved upper case,
│   │                    # no spaces) and agencyName, required on every submit; forms submitted earlier keep them empty until support fills them
│   │                    # `GET xvi-fc/form-status/:ulbId/:yearId` also returns `stateConditions` — the State-filed SFC answer, Elected
│   │                    # Body status, FC Unspent Yes/No (per ULB; the amount is not sent) and ULB-wise allocation for that one ULB (`ulb-state-conditions.service.ts`). Each
│   │                    # entry is `visible: false` with no value until PMU has acted on all 5 State forms (approved 15/5/7 or returned 14/16/6,
│   │                    # `ULB_PMU_DECIDED_STATE_FORM_STATUSES`; a whole-State SFC exemption counts for SFC); then each form on its own:
│   │                    # approved -> `visible` with its value, returned -> `returned` (+ `ineligible` if PMU ticked it); a ULB user may only
│   │                    # read its own ULB.
│   │                    # `stateConditions.ineligibleForms` (TS-1490) lists the State forms PMU returned with "Mark ineligible" ticked
│   │                    # (`markedIneligible` on the form, still at 14 or a draft at 2; an exempt SFC is left out), with PMU's remark; not gated by `visible`, shown on every ULB's
│   │                    # Conditions page until the State resubmits
│   ├── state/           # sfc-status, elected-urban-local-bodies, devolution-formula, fc-unspent-declaration, gtc, dashboard,
│   │                    # notifications (read-only feed for the State navbar bell + sidebar dots: the 5 State
│   │                    # forms' raw status via MohuaStateConditionsService + a count of ULB forms awaiting
│   │                    # State review + a count of claim letters MoHUA returned (16/6) with no letter submitted
│   │                    # in the same slot since; stateless, nothing stored),
│   │                    # state-profile (the State's own department details + PFMS SLS Code on its `states` document,
│   │                    # `xviFcProfile` + top-level `slsCode`: GET/PUT xvi-fc/state-profile[/department|/pfms]; STATE scope only, state from the token;
│   │                    # save needs MANAGE_USERS = the State Admin; shown on the State Team & Roles page; not yet used by the claim letter),
│   │                    # request-exemption (discretionary STATE→MoHUA exemption requests, formId 34 — see
│   │                    # master/form-json-config/CLAUDE.md's formId registry). Two branches share one collection
│   │                    # (xvifc_eligibility_exemptions): per-ULB (`ulb` a real ObjectId, one document per
│   │                    # {ulb,year}, reasons formId 23/30/31/36/25/32/33) and whole-state (`ulb: null`, one document per
│   │                    # {state,year}, reasons formId 22 e.g. SFC) — each DB-enforced by its own partial unique
│   │                    # index (see xvi-fc-eligibility-exemption.schema.ts). One data[] entry per requested formId.
│   │                    # One submission may name up to 50 ULBs: one document each, all checked first and written
│   │                    # in one transaction (any blocked ULB rejects the lot), entries sharing a `batchId`.
│   │                    # Before filing (STATE) and again before approving (MoHUA), formId 30/31 check the real
│   │                    # per-ULB Annual Accounts section's own status isn't already past ULB_EDITABLE_STATUS_IDS;
│   │                    # formId 22 checks SFC Status's own status the same way against STATE_EDITABLE_STATUS_IDS
│   │                    # (request-exemption.service.ts's assertUlbCanFile/assertTargetStateFormsEligible,
│   │                    # request-exemption-mohua.service.ts's assertSectionStillEligible) — both
│   │                    # request-exemption modules directly inject the target schemas' models for this, a small
│   │                    # deliberate coupling (not routed through XviFcCommonModule) since only these read-only
│   │                    # eligibility checks need them. formId 23 (Elected Body) is checked too, but on a
│   │                    # different axis — its row-level domain value (electedBodyStatus) and submission-workflow
│   │                    # status (rowStatus) are decoupled (see elected-urban-local-bodies/CLAUDE.md), so filing/
│   │                    # approving is blocked when the ULB's current row is already eligible per Elected Body's
│   │                    # own claimEligibility.evaluator.config.rowEligibleValues (read live, not hardcoded), not
│   │                    # when it's merely been submitted. DUR 36 / SLB 32 / PFMS 33 (found by {ulb}) use the AFS rule,
│   │                    # FC Unspent balance 25 the Elected Body rule. DUR / SLB / PFMS block their ULB writes (409)
│   │                    # while a request is pending or approved and show it on the ULB page and the State's ULB list
│   │                    # (see state/request-exemption/CLAUDE.md).
│   ├── mohua/           # overview (read-only cross-state endpoint: GET xvi-fc/mohua/overview/:yearId — every state's
│   │                    # stage derived from its 5 state-condition forms' currentFormStatus + allocation (basic + performance) +
│   │                    # expected-ULB count; MOHUA/DOE/PMU (read-only)/ADMIN scope only, never cached — the three dashboard
│   │                    # controllers check `isNationalDashboardScope` (MoHUA + DoE + PMU, whose Overview is this same
│   │                    # dashboard; common/utils/xvi-fc-scope.util.ts), other MoHUA reads `isMohuaViewScope`) plus the per-state
│   │                    # GET xvi-fc/mohua/state/:stateId/:yearId (allocation, the 5 condition forms, per-form ULB
│   │                    # submission counts), the state's paginated ULB list GET xvi-fc/mohua/state/:stateId/:yearId/ulbs (search,
│   │                    # sort by ULB name/allocation, allocation from the Devolution Formula active dataset, unspent balance
│   │                    # (`unspentAmount`, crore) from the state's FC Unspent declaration rows, per-form
│   │                    # submitted flags; GET .../ulbs/export returns the same table as an Excel file — same search/sort, every
│   │                    # page, each form as "Submitted" / "Not submitted"; in this table the allocation/unspent/elected-body
│   │                    # cells show a value only while that State form is at 13/5/7 (PMU review, MoHUA review, acknowledged), else
│   │                    # null — MOHUA_STATE_ULBS_VISIBLE_STATE_FORM_STATUSES in mohua-overview.constants.ts), and one ULB's form statuses GET xvi-fc/mohua/ulb/:ulbId/:yearId/forms (status
│   │                    # text + `submitted`; the "submitted" rule — MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES: approved by State (8) or later, or exempt —
│   │                    # lives only there, never in the UI). MoHUA also READS the PMU review GETs (view-only, see
│   │                    # common/services/CLAUDE.md) and the per-ULB SLB / bank-account GETs (no stub writes for MOHUA), and
│   │                    # fc-unspent-declaration and request-exemption review workflows (each a separate module,
│   │                    # decoupled from its own STATE-side module — mirrors fc-unspent's own split)
│   │                    # claim-letters (read-only Claims & Submissions screens: GET xvi-fc/mohua/claim-letters/:yearId/:installment — every
│   │                    # state's first-claim status, installment allocation (half of basic + performance from grantAllocation) and amount claimed, plus a national `overview` (total allocation; claims submitted / under SO review / approved = 5+7 / returned, each with claims, states and amount; `recommendedToDoe` = signed OMs only, see mohua/claim-letters/CLAUDE.md — released isn't tracked yet); .../state/:stateId/:yearId/:installment — one
│   │                    # state's letters (with its own `recommendedToDoe`); .../letter/:id and .../letter/:id/ulbs; .../ulb-eligibility/:stateId/:yearId/:installment — every ULB of a
│   │                    # State, live: the letter's condition columns (a failed ULB form shows its own status), Eligible / Ineligible (a failed
│   │                    # ULB condition or no devolution allocation; a failed State condition is a banner; the page's toggle adds an
│   │                    # Exemption bucket for ULBs with an exemption request, see mohua/claim-letters/CLAUDE.md) and the letter holding it. The
│   │                    # condition check is cached 15 min in Redis (`mohuaUlbEligibility:*`, refresh=true rebuilds once the copy is over a minute old; cleared when
│   │                    # the SO approves or returns a letter, MoHUA decides an exemption, or PMU / the State undo acts on a ULB form; Redis errors fall back to no cache); locks and letters are read
│   │                    # live; column filters, sort and paging run in memory (MohuaUlbEligibilityService). Lists letters at status 15 (under SO review), 16 (returned by the SO),
│   │                    # 5 (under MoHUA review), 6 (returned by MoHUA) and 7 (acknowledged, read-only) that are READY, not abandoned and not superseded — MOHUA_CLAIM_LETTERS_LISTED_STATUSES;
│   │                    # each letter row and the letter detail carry its `batchNumber` (1 to formjson 26 `meta.maxClaimLetters`, default 3) and `returnedWith` (the letter whose State-form return also returned it, ADR 0009). A state's letters response also carries a
│   │                    # `summary` band (ULBs claimed/pending, ULBs per status, amount claimed, balance) that reuses the State-side
│   │                    # ClaimLetterEligibilityService (status buckets, ULB locks); a returned letter's amount is not "claimed". MoHUA/DoE/PMU (read-only, for the national dashboard)/ADMIN only; the State-side
│   │                    # claim-letter reads are State/ADMIN only, so MoHUA has its own module. POST .../letter/:id/approve (MoHUA admin or reviewer = the Section Officer: APPROVE_STATE_SUBMISSIONS; team management stays admin-only) is the SO step: it moves a
│   │                    # letter under SO review (UNDER_REVIEW_BY_SO, 15) to UNDER_REVIEW_BY_MOHUA (5) and logs it in one transaction,
│   │                    # pinned on the status + `revision` the page showed. It first re-runs the letter's conditions fresh, as submit
│   │                    # does (409 naming the ULBs that no longer hold; the SO returns instead). It also moves the letter's State/ULB forms
│   │                    # (and rows) to 5 and approves the pending exemptions it relied on, in the same transaction
│   │                    # (ClaimLetterFormStatusService, which refuses if a form changed or was deleted since submit, and logs each moved
│   │                    # form in that form's own history). A return emails the State users and each ULB whose own forms reopened, after
│   │                    # commit (FormReturnedNotificationService.notifyClaimLetterReturned). See state/claim-letter ADR 0007.
│   │                    # POST .../letter/:id/return is the SO's return (15 -> 16): the letter closes (also flagged isAbandoned, so its
│   │                    # batch slot and ULB locks are freed and the State builds a new letter; MoHUA still lists it) and only what
│   │                    # the SO marked goes to 16. The SO first marks the ULBs to return (PUT .../letter/:id/ulb/:ulbId/decision,
│   │                    # or many at once with one remark: PUT .../letter/:id/ulbs/decision, e.g. every ULB whose Elected Body
│   │                    # term ends before the cutoff, state/claim-letter ADR 0012; marks:
│   │                    # RETURNED with that ULB's forms, Elected Body / FC Unspent / Devolution rows and remark, or PENDING to clear;
│   │                    # there is no approved mark - an unmarked ULB counts as fine; an "Eligible via exemption" ULB is marked only
│   │                    # through `rejectExemptionFormIds`, its own discretionary exemptions still at 5), saved as
│   │                    # `soDecision` on the claim ULB row; approve is refused while any ULB is RETURNED, and the return body carries
│   │                    # only the State-wide items (claim letter, SFC, GTC) (see state/claim-letter/CLAUDE.md). SFC and GTC take an SO mark too
│   │                    # (TS-1507, PUT .../letter/:id/state-form/:formId/decision: APPROVED / RETURNED / PENDING, while returnable), saved in the
│   │                    # letter's `soStateFormDecisions`; like a ULB mark it moves nothing, and approve is refused while either is RETURNED. MoHUA's final 5 -> 7 and its return (6) are not built yet. The State's claim-letter submit now lands on 15. Status 16 is
│   │                    # RETURNED_BY_SO (shown as "Returned for Correction"); see CLAIM_LETTER_APPROVED_STATUSES (7)). A State may have several letters under
│   │                    # SO review at once (state/claim-letter ADR 0009): SFC/GTC are returnable only at 15 (the detail's `stateForms` names the letter that
│   │                    # accepted them), and a return that reopens a State form also returns the State's other letters at 15 (`otherLettersUnderReview`,
│   │                    # sent back as `affectedLetterIds`; a changed set is a 409) and clears its drafts' signed letters, all in one transaction.
│   │                    # om (Office Memorandum, one per claim letter the SO verified: GET xvi-fc/mohua/om/:yearId/:installment lists
│   │                    # States and their verified letters; .../letter/:id/document + PATCH .../draft (the "No." and "Dated" boxes);
│   │                    # POST .../letter/:id/generate numbers it OM/<STATE>/<FY>/<n>, freezes its content, keeps the SO's edited text (PUT .../letter/:id/document saves edits to the draft or generated OM, POST .../letter/:id/document/reset restores the system text, both until the signed upload);
│   │                    # GET :omId/pdf returns one PDF: the edited OM, the claim letter's ULB lists (frozen with the OM), then the
│   │                    # claim letter's annexures from its frozen final PDF; PUT :omId/signed-file (PDF, 5 MB); GET history/:yearId/:installment. The GETs are open to MoHUA, DoE and
│   │                    # PMU (read-only monitoring) and ADMIN; draft, generate, edits and the signed upload are MoHUA's. The SO's approve copies
│   │                    # the letter's ULBs into xvifc_om_ulbs; rows A-K come from the claim letter's own document — see mohua/om/CLAUDE.md)
│   ├── pmu/ulb-forms/   # PMU review of ULB forms (AFS/PFS/PFMS/DUR): approve 8 -> 15, return 8 -> 14, undo, bulk approve;
│   │                    # shown to ULB/State users as MoHUA. Writes go through common/ulb-form-workflow (per-form adapters,
│   │                    # registered once in its UlbFormWorkflowAdaptersModule). A ULB form's status history is the shared
│   │                    # GET xvi-fc/form-history/ulb/:formId/:id (common/form-history, any role, scoped).
│   │                    # See pmu/ulb-forms/CLAUDE.md and its ADR 0001
│   ├── admin/form-actions/ # Portal Admin (ADMIN scope only) actions on ULB forms, driven by `formjsons.adminWorkflow`
│   │                    # (read + validated by common/admin-workflow) and bounded by a per-form adapter. SLB only today: "Return to ULB"
│   │                    # moves 8 -> 4 (shown "Returned"), blocked while the ULB is in any claim letter (draft too), logged in
│   │                    # xvifc_slb_form_logs. GET :yearId/forms, GET :formId/:yearId/ulbs, GET/POST :formId/:yearId/ulb/:ulbId,
│   │                    # plus bulk: GET :formId/:yearId/bulk-preview (a State's eligible/excluded ULBs) and POST
│   │                    # :formId/:yearId/bulk (ticked ULBs or a State; ineligible ones skipped with a reason, rows share a
│   │                    # batchId). See admin/form-actions/CLAUDE.md and its ADRs 0001-0002
│   ├── side-menu/, cache/, common/ # XviFcCacheService/Interceptor, form-actors, form-status-access helpers,
│   │                     # YearAccessService (dynamic year access/exemption for new ULBs - see below),
│   │                     # XviFcUlbOptionsService/Controller (GET xvi-fc/ulb-options?stateId=&yearId= - a
│   │                     # generic, eligibility-filtered "pick a ULB" source for any feature with no
│   │                     # per-ULB business logic to attach; a feature needing that attaches it gets its
│   │                     # own dedicated ulb-options service instead, e.g. claim-letter/fc-unspent-declaration)
│   │                     # shared across sub-features
│   │   └── common/reminders/    # Dwell-time reminder crons (daily 9AM IST): ULB Nodal Officer nudge for
│   │                            # Annual Accounts stuck IN_PROGRESS (every 3 days), STATE digest (HTML
│   │                            # table + PDF attachment) for Annual Account/Bank Account forms stuck
│   │                            # UNDER_REVIEW_BY_STATE (every 7 days). Cadence tracked via a
│   │                            # `lastReminderSentAt` timestamp on each form doc, never a stored day
│   │                            # count. Also `WeeklyStateSummaryService` (Monday 11AM IST) — per-state
│   │                            # Annual Account status counts (Not Started/Under Review/Approved/
│   │                            # UNDER_REVIEW_BY_MOHUA + a 10-day-stale review count), one email per
│   │                            # state to users with role STATE and an assigned xviFcSubrole
│   │                            # (admin/reviewer/viewer) AND isXVIFCProfileVerified: true. These 3 crons
│   │                            # are gated by the single `XVIFC_REMINDER_CRONS_ENABLED` env flag — each
│   │                            # `@Cron`-decorated method checks it and no-ops if not exactly 'true'; the
│   │                            # manual trigger endpoints call the underlying method directly and bypass
│   │                            # the flag. Email copy for all three lives in DB-backed `EmailTemplate`
│   │                            # rows (slugs `ulb-in-progress-reminder`/`state-review-reminder`/
│   │                            # `weekly-state-summary`) — `RemindersModule.onModuleInit` auto-seeds all
│   │                            # four templates on every app boot (idempotent, no manual step needed);
│   │                            # the `POST xvi-fc/reminders/seed-*-template` endpoints still exist for an
│   │                            # on-demand re-seed without restarting the app. Also
│   │                            # `FormReturnedNotificationService` (slug `form-returned-notification`) —
│   │                            # event-triggered, not a cron: fires once, synchronously, the moment
│   │                            # STATE returns an Annual Account section or Bank Account form (called
│   │                            # from `decideSection`/`decideBankAccount`), so it is NOT gated by
│   │                            # `XVIFC_REMINDER_CRONS_ENABLED` and has no `send-*-now` endpoint. Never
│   │                            # throws — a notification failure must not fail the underlying decision.
│   │                            # The same service's `notifyStateFormReturned` (second template, slug
│   │                            # `state-form-returned-notification`, also auto-seeded) emails every
│   │                            # verified STATE user of a state when PMU returns one of the 5 State forms
│   │                            # (SFC, Elected Body, ULB-wise Allocation, FC Unspent, GTC) or MoHUA returns
│   │                            # FC Unspent. Fires once per return event, after the write: whole-form
│   │                            # reject (with the remark), or the moment row review settles a row-bearing
│   │                            # form to RETURNED_BY_PMU (no remark — those live per row). The copy never
│   │                            # names PMU/MoHUA. `notifyReturnedByMohua` (slug `ulb-form-returned-by-mohua`, also
│   │                            # auto-seeded) emails the ULB after PMU returns one of its forms, worded "Returned by MoHUA"
│   │                            # (pmu/ulb-forms). Reached via `XviFcCommonModule`, which re-exports
│   │                            # `RemindersModule`.
│   └── xvi-fc.module.ts # composition root importing the feature modules above
├── module/forum/        # 16th FC discussion forum (migrated from the standalone cf-next-forum Next.js app):
│                        # threads/comments/likes/bookmarks/categories under `/api/v2/forum/*`, ADMIN moderation
│                        # under `/api/v2/forum/admin/*`. Uses the shared JWT auth (no login of its own); schemas
│                        # live in schemas/forum/. Data is in its own database `FORUM_DB_NAME` (default `forum_db`,
│                        # same server, connection `forum_db` via `ForumDbModule`/`useDb`); users stay in the main
│                        # DB. Collections keep the old standalone-app names (threads, comments, ...), so existing
│                        # forum_db data is read in place. The 3 canonical categories are inserted on boot only
│                        # when missing, so ADMIN edits to them persist. A comment soft-delete stamps one
│                        # `deletionBatch` on everything it removes; restore undoes only that batch, so a reply
│                        # deleted on its own stays deleted. A like / bookmark and its counter change in ONE
│                        # transaction (`ForumService.changeMembership`): the membership write and an `$inc` of
│                        # exactly what it changed commit together or not at all, so overlapping clicks or a
│                        # failed counter write cannot drift the count (needs the replica set Mongo already has).
│                        # Authors show as a forum display name, not the account name: the ULB name, "State DMA,
│                        # <State>" or "MoHUA" (`common/utils/forum-display-name.util.ts` — the one rule, also
│                        # returned as `forumDisplayName` in the login/refresh user payload). It is resolved live
│                        # on every read (`ForumService.withDisplayNames`/`displayNames`: 3 batched queries —
│                        # users, ULBs, States), so old posts and renamed ULBs show correctly with no migration;
│                        # the name stored on a post is only a fallback for deleted users and the search index.
│                        # Thread lists carry a read-time `lastReply` (latest non-deleted
│                        # reply). Users report a thread/reply once each (`reports` collection, unique per
│                        # user+item → 409); ADMINs review open reports at `forum/admin/reports` — "hide" reuses
│                        # thread unpublish / reply soft-delete (restorable from the Threads admin), "dismiss"
│                        # keeps the post.
├── users/               # User CRUD with repository pattern. The three national teams — MoHUA, PMU (`MOHUA_PMU`) and DoE
│                        # (`XVIFC_DOE`) — share one set of team-management methods (list / invite / re-role / transfer
│                        # Submitter / remove) parameterised by a `TeamConfig` in users.service.ts; the controller exposes
│                        # `mohua-members`, `pmu-members`, `doe-members` (+ `invite-*-member`, `*-permission-matrix`).
│                        # PMU/DoE matrices are generated from permissions.map.ts so they cannot drift from what is enforced
│                        # ADC (Assam Autonomous District Council) teams: `adc-members`, `invite-adc-member`, `adc-permission-matrix` (see Authorization)
├── master/adc/          # GET master/adc (ADMIN: any/one state; State DMA: own state) - the ADC picker. Portal Admin (ADMIN) management:
│                        # GET master/adc/manage (one aggregation: counts + ADC Admin + adminStatus; search ADC name or Admin
│                        # name/email, adminStatus ACTIVE/INVITED/NOT_SET, sort name/state/ulbCount/memberCount), GET :id (detail
│                        # header), GET :id/members (search name/email/mobile, level, status, excludeAdmin - also Change Admin's
│                        # search), GET :id/ulbs (via UlbService.findAll's `adc` option), POST (ADC + its Admin in one go; the
│                        # ADC is deleted again if the Admin invite fails), PATCH :id (name only), PUT :id/admin (promote / invite
│                        # a new Admin), DELETE :id (hard delete, only with no ULBs and no member besides the Admin). Every list is
│                        # PaginatedResult, limit clamped to 20 (adc.constants.ts, AdcPageQueryDto).
│                        # audit/ holds AdcAuditLogService (adc_audit_logs history, see Authorization)
├── admin/
│   ├── afs-digitization/ # AFS file processing with BullMQ queues
│   └── ulb-types/       # ADMIN-only CRUD for the `ulbtypes` reference-data collection (in particular
│                        # `ineligibleForGrantCycles`); calls UlbEligibilityService.invalidate() on
│                        # every create/update/remove that touches that field
├── announcements/       # MoHUA Announcements (TS-1458), for every module and role: GET announcements/latest (home page card, 5 newest),
│                        # GET announcements (paged; `open=<id>` returns the page holding that one), POST announcements (multipart: `data` JSON + optional PDF `file`), POST :id/withdraw.
│                        # Writers are role MoHUA with sub-role explicitly `viewer` (`isAnnouncementWriter`): stricter than
│                        # WRITE_ANNOUNCEMENTS alone, which ADMIN also holds. No edit. `endsAt` is computed at publish (day after the expiry
│                        # date, or 3 months on, IST), so no cron expires them. MoHUA reads all of them; everyone else only active ones for
│                        # their role or State, from one shared query. Both GETs record views (unique per announcement + user;
│                        # MoHUA and users with no State are not counted); only writers get `viewsByState`
├── web/
│   ├── resources-section/ # Resource downloads + async ZIP generation
│   └── cop-registration/  # Public Community of Practitioners registration (no sign-in), in two steps (TS-1625).
│                          # Step 1, POST cop-registration: every valid answer set is accepted; there is no experience
│                          # check (0 years is fine, the years are only saved for MoHUA). It creates one `users` doc (role
│                          # PRACTITIONER, status `NA` = not in MoHUA's queue yet, an unusable random password) with the
│                          # answers, both consents ({accepted, version, at} each) and `stage: REGISTERED` in its
│                          # `practitionerProfile` sub-document (schemas/user/practitioner-profile.schema.ts); response
│                          # { email, name, profileToken }. Mobile AND email of a practitioner still at Step 1 get 409
│                          # COP_PROFILE_INCOMPLETE instead (one of them alone gets COP_CONTACT_TAKEN) (the page offers POST .../profile/resend-link: both OTP tokens,
│                          # read-only; 60 s cooldown; issues a new link, and puts the earlier one back if the email cannot be queued). City must be one of GET .../cities?stateId=
│                          # (the State's active ULB names cleaned into city names, or a typed list for a UT with no
│                          # ULBs; cop-cities.service.ts, Redis 1 h). The profile link (cop-profile-link.util.ts) is
│                          # `<userId>.<nonce>.<HMAC(JWT_SECRET)>`; only the nonce is stored, a new nonce kills older
│                          # links, it expires after 30 days or when Step 2 is saved, and the page reads it from the URL
│                          # fragment (#profile=). Email 2 ("Complete your profile") goes out once, via an atomic claim
│                          # on `profileLinkEmailSentAt`: on "Do this later" (POST .../profile/link) or from the 5-minute
│                          # job (cop-profile-link.cron.ts) an hour after Step 1; never if Step 2 came first; the claim is undone
│                          # (and "Do this later" answers 503) when it cannot be queued; CoP email jobs retry 3 times with backoff.
│                          # Step 2, POST .../profile/lookup { token } (greeting; token in the body, never in a URL) then POST .../profile (multipart: `data` = JSON, optional
│                          # `cv` PDF ≤ 5 MB, checked by its %PDF- bytes, stored privately in S3, deleted again if the save loses): work blocks STATE_1
│                          # (required), STATE_2/STATE_3 (one State each) and OTHERS (several), each optional block
│                          # checked only when partly filled; ULBs (GET .../ulbs?stateIds=) must belong to the block's
│                          # States. Saving sets status PENDING (MoHUA's queue), `stage: SUBMITTED` and sends email 3.
│                          # The 2 emails are `EmailTemplate` rows (cop-complete-profile / cop-application-received;
│                          # numbered 2 and 3 after the shared email doc) seeded on boot if missing, editable without a deploy, sent from
│                          # COP_EMAIL_FROM (default outreach@cityfinance.in) via the email queue's `from`. Mobile + email must each have passed the
│                          # existing OTP flow (auth/sendOtp purpose mobile-verify / email-verify, then
│                          # auth/verifyMobileOtp / auth/verifyEmailOtp). A pass returns a random one-time
│                          # `verificationToken`, also stored as the value of `otp:verified:{purpose}:{id}`
│                          # (OTP_VERIFIED_TTL_SECONDS, default 30 min); a re-verify replaces it, but sending a new OTP
│                          # never touches it (anyone can ask for an OTP to any contact). Submit first rejects a taken
│                          # contact (409, no pass used), then sends both tokens and claims (deletes) both keys atomically
│                          # (RedisService.claimAll, a Lua script that returns their remaining TTLs), so concurrent submits
│                          # cannot reuse a pass and nobody without the token can use a verified contact. If the save then
│                          # fails, the passes not at fault go back via RedisService.restoreIfAbsent (SET NX with the TTL
│                          # left, never overwriting a newer pass; a failed restore is logged, never thrown). One
│                          # registration per email runs at a time (Redis lock `cop:register-lock:{email}`, 30 s, else 409
│                          # COP_REGISTRATION_IN_PROGRESS), which covers saves that finish within 30 s; the
│                          # `practitioner_email_unique` partial unique index (users.email, role PRACTITIONER, not deleted)
│                          # covers the rest — build it with `npm run migrate:cop-practitioner-email-index`.
│                          # *-verify OTPs keep their state, cooldown, resend count and lockout per caller IP + contact,
│                          # so a stranger cannot cancel, rate-limit or lock out someone's own OTP (verify must come from
│                          # the same IP as the send). Each verify counts its attempt atomically before comparing
│                          # (`otp:attempts:*`) and uses the OTP up atomically, so parallel requests cannot exceed the
│                          # attempt limit or get two tokens. An email-verify OTP that cannot be queued returns 503 and
│                          # rolls back its state and cooldown. Submit must send `consentVersion` equal to the current
│                          # COP_CONSENT_VERSION (else 400 COP_CONSENT_CHANGED); it is saved. Sends are also capped per 24 h per caller IP + contact
│                          # (OTP_DAILY_CAP, default 10) and per contact from all callers (OTP_DAILY_CONTACT_CAP, default
│                          # 30, bounds flooding one inbox/number; only real sends count), both via
│                          # RedisService.incrWithTtl. Submit checks both tokens (read-only) before anything else, so it
│                          # never reveals whether a contact is registered to a caller without both passes. A mobile already in `mobile` on ANY
│                          # user (deleted too — unique index), or in censusCode/sbCode/a contact-number field of a
│                          # non-deleted user (what OTP login resolves a number against), or an email (ignoring case) on a
│                          # non-deleted user or in a deleted user's `originalEmail` returns 409 COP_CONTACT_TAKEN.
│                          # PRACTITIONER cannot be given through user CRUD (ADMIN_ASSIGNABLE_ROLES), and auth/check-user
│                          # always returns loginFlow OTP for it (it has no usable password). GET .../options serves the option lists, the State list
│                          # (UTs included) and the field limits; POST .../check-availability answers only for contacts
│                          # sent with their verificationToken (no probing other people's contacts) and does not use up
│                          # the pass. MoHUA review ("Selected" / "Not selected") is not built yet
├── common/              # Global filter (HttpExceptionFilter), interceptor (ResponseTransformInterceptor)
├── core/                # Redis, S3, SES, email queue, nodemailer
├── schemas/             # All Mongoose schemas (38 total, incl. schemas/xvi-fc/ for the xvi-fc module)
├── middleware/          # LoggerMiddleware, RecaptchaMiddleware
└── views/mail/          # Handlebars email templates
```

### xvi-fc Dynamic Year Access

Replaces the old module's hardcoded `Ulb.access_20xx` boolean fields (deprecated, confirmed unused in this app, left in place only because the separate old Express app still reads them) with two admin-set facts on `Ulb` (`startYear`, `yearAccess`) plus a per-formId `formJsonConfig` collection, so a genuinely new ULB can be exempted from specific forms without a schema/code change per year.

Full docs live with the code, not here: [`module/xvi-fc/common/services/CLAUDE.md`](src/module/xvi-fc/common/services/CLAUDE.md) (the mechanism — `YearAccessService`, the data model, lazy materialization) and [`master/form-json-config/CLAUDE.md`](src/master/form-json-config/CLAUDE.md) (the config side, the formId registry, and how to extend this to a new form).

### Database

One physical connection (`MONGO_URI`), two logical databases selected by name:

- `MONGO_DB_NAME` — main app database, set as `dbName` on the default `MongooseModule.forRootAsync` connection
- `DIGITIZATION_DB_NAME` — digitization database, exposed as connection `'digitization_db'`. `src/core/database/digitization-db.module.ts` (global) derives it from the default connection via `connection.useDb(DIGITIZATION_DB_NAME, { useCache: true })` instead of opening a second socket/connection pool — both databases must live on the same server/cluster reachable via `MONGO_URI`.

When defining models that belong to the digitization DB, use `MongooseModule.forFeature([...], 'digitization_db')` and inject with `@InjectModel(Model.name, 'digitization_db')`.

### Authentication Flow

1. Login → `LoginService` validates credentials → `AuthService` issues JWT access token (15m) + refresh token (7d)
2. Refresh token is hashed and stored on the user document; sent to client as HTTP-only cookie
3. `JwtStrategy` extracts the access token from `Authorization: Bearer` or `x-access-token` header
4. `JwtRefreshStrategy` extracts the refresh token from the `refresh_token` cookie and compares against the stored hash
5. `JwtAuthGuard` is registered globally (APP_GUARD); routes decorated with `@Public()` bypass it
6. OTP login: `OtpService` generates + sends OTP, stored in Redis with `OTP_TTL_SECONDS` TTL. A successful OTP login
   sets `status: 'APPROVED'` (approving a PENDING user) for every role **except** `PRACTITIONER`: for a practitioner
   not yet APPROVED by MoHUA, `sendOtp` (login and forgot-password) refuses with 403 "Your registration is waiting for
   MoHUA's review." / "Your registration was not approved." (no reason) / for status `NA` (Step 2 not done) "Your
   registration is not complete. Use the link we emailed you to complete your profile." and sends nothing — a silent reply would hide
   nothing, as the public `auth/check-user` already returns every account's status — `verifyOtp` and
   `forgotPasswordReset` refuse it too, and OTP login never changes a practitioner's status. Password login (`LoginService`,
   including the `USER_IDENTITY` master password) refuses a practitioner that is not APPROVED with the same messages, after
   the credentials are checked (`module/auth/practitioner-login.util.ts`)
7. XVI-FC grant-cycle eligibility gate: for `Role.ULB` users logging in with `dto.type` of `16thFC`/`XVIFC`, `LoginService.login()` checks `UlbEligibilityService.isUlbEligibleForGrantCycle(ulb, 'XVIFC')` — checked only _after_ credentials are confirmed valid (never before, to avoid leaking a ULB's eligibility to an unauthenticated caller) — and rejects with `ForbiddenException` before issuing tokens if the ULB's type is excluded (e.g. Cantonment Board). `GET /auth/me` also exposes a live `isEligibleForXviFc` flag for already-authenticated sessions. `OtpService.verifyOtp()` deliberately does **not** carry this gate — it's a shared endpoint used by every grant cycle (15th FC, Ranking, etc.), and neither `VerifyOtpDto` nor the Redis OTP record carry a `type`/grant-cycle field to scope a check on the way `dto.type` lets `login()` do; a Cantonment-Board ULB that authenticates via this path is still blocked at the XVI-FC write-path guards (`assertUlbEligibleForGrantCycle`) and the frontend's `/xvifc/**` route guard (which re-derives eligibility live via `/auth/me`, independent of how the token was issued).

### Authorization

Roles are defined in `src/module/auth/enum/role.enum.ts`, including `xvi-fc`-specific ones (`PMU`, `AAINA`, `ULB-EDITOR`/`ULB-VIEWER`, `STATE-EDITOR`/`STATE-VIEWER`) and `PRACTITIONER` (a Community of Practitioners registrant from `web/cop-registration`; cannot sign in until MoHUA approves the registration — see Authentication Flow step 6). Protect routes with:

```ts
@Roles(Role.ADMIN, Role.STATE)   // applied at controller or handler level
@UseGuards(RolesGuard)
```

`RolesGuard` reads `@Roles()` metadata; if no metadata is set the route is accessible to any authenticated user.

**DoE (`XVIFC_DOE`, scope `DOE`) is a read-only copy of the MoHUA dashboard.** Its permission table (`XVIFC_DOE_PERMISSIONS`) holds only view permissions — plus `REVIEW_STATE_SUBMISSIONS_PMU`, which is just the read gate for the read-only form screens — and the admin (Submitter) additionally manages the DoE team. Because ~50 write endpoints have no decorator-level role check and rely on service-side checks, `DoeReadOnlyGuard` (registered right after `JwtAuthGuard`, `auth/guards/doe-read-only.guard.ts`) rejects every non-GET request from a DoE user except an explicit allowlist (own session/profile/notifications, DoE team management) — this also covers the unguarded `POST file/signed-url`. A new endpoint that a DoE user must be able to _write_ has to be added to that allowlist; one a DoE user must _read_ needs `isMohuaViewScope` wherever MoHUA's read is allowed (and wherever MoHUA's read skips an exemption-stub write).

**ADC users (Assam Autonomous District Councils) are not a role** — they are `Role.STATE` users with `users.adc` set (an ObjectId into the `adcs` collection; `null` = a normal State DMA user). A ULB belongs to an ADC through `ulbs.adc` (set by an ADMIN via `PATCH master/ulb/:id/adc`, or stamped from the ADC user who registers it). `isAdcUser(user)` (`auth/roles-xvi-fc.helper.ts`) is the single test; `getEffectivePermissions` gives an ADC user the small `XVIFC_ADC_PERMISSIONS` table (review/approve ULB submissions only) and ignores `permissionOverrides`. Four layers keep them in their lane: (1) every State-form route already needs a State-form permission, so it denies them; (2) `AdcAccessGuard` (`auth/guards/adc-access.guard.ts`, registered after `DoeReadOnlyGuard`) denies an ADC user _every_ route — GETs included — that is not on its allowlist, so **a route an ADC page needs must be added to that allowlist**; (3) per-ULB ownership goes through `canViewUlb` / `canDecideUlb` (`module/xvi-fc/common/utils/xvi-fc-state-access.util.ts`) plus `resolveAdcScopeFilter` on every `state/ulb-submissions` list — access follows the ULB's _current_ `adc`, checked live, and the State DMA is view-only on an ADC-owned ULB (the list rows carry `adcName` and a per-row `canReview`); (4) any query that audiences "State users" by `role: STATE` adds `adc: null` (reminder crons, `getStateMembers`, subrole auto-assignment), and the weekly State summary's "Under state review" / "Review delayed" counts leave out ADC-owned ULBs. The Portal Admin owns ADCs (`master/adc`): it creates each ADC together with its ADC Admin and can replace that Admin; `POST users` no longer takes `adcId`. Each ADC has exactly one admin, DB-enforced by the partial unique index `uniq_active_adc_admin` on `users` (an E11000 maps to `409 ADC_ADMIN_EXISTS`; every Admin change demotes before it promotes and re-promotes on failure). The ADC admin manages their own Reviewers and Viewers through the `users/*adc-*` routes; a non-ADC State user is refused there (403 - the State DMA has no ADC team access). An inactive ADC's team is frozen (no invite / level change / transfer; list and remove still work), and invite/restore never moves a removed user across an ADC boundary (`409 EMAIL_REMOVED_OTHER_TEAM`). History: `AdcAuditLogService.record` (`master/adc/audit`, its own module to avoid an Adc <-> Users import cycle) writes one `adc_audit_logs` entry per real change - ADC create / rename / delete, Admin changes, ULB moves (`assignAdc`), team invites / restores / level changes / removals - only after the change succeeds, never for no-ops, failures or reads, with no emails or mobiles; a failed log write is logged, never thrown. There is no screen for it yet. The sidebar for an ADC user is always served as menu role `STATE_ADC` regardless of the URL; the `STATE_ADC` sidebar rows (copies of the STATE rows) are inserted with hand-run DB queries, after which `DELETE xvi-fc/admin/cache/side-menu` must run.

### Response Shape

`ResponseTransformInterceptor` wraps every response:

```json
{ "success": true, "data": ..., "timestamp": "..." }
```

Auth endpoints (`/login`, `/refresh`, `/verifyOtp`) are special-cased to flatten to:

```json
{ "success": true, "token": ..., "user": ..., "timestamp": "..." }
```

`HttpExceptionFilter` normalizes errors to:

```json
{ "statusCode": ..., "message": ..., "timestamp": "...", "path": "..." }
```

Custom status codes in use: `440` (session expired), `422` (invalid OTP), `409` (duplicate resource).

### BullMQ Queues

Queue name constants are in `src/core/constants/queues.ts`. There are five queues:

- `EMAIL_QUEUE` — async email sending via Nodemailer
- `AFS_DIGITIZATION_QUEUE` — AFS file processing
- `AUDITORS_REPORT_OCR_QUEUE` — OCR for audit documents
- `ZIP_RESOURCES_QUEUE` — async ZIP generation
- `ANNUAL_ACCOUNT_PROCESSING_QUEUE` — OCR validation for `xvi-fc` ULB annual account uploads (processed in `module/xvi-fc/ulb/annual_accounts/annual-account-ocr.processor.ts`)

BullBoard admin UI is at `/admin/queues` (HTTP basic auth via `ADMIN_USER`/`ADMIN_PASSWORD`).

### Key Global Providers

Registered in `AppModule` and available everywhere:

- `CacheModule` (global, 5-min TTL, **in-memory** — local to a single Node process, not shared across
  replicas; prefer `RedisService` over this for anything that must invalidate consistently across
  instances, e.g. `UlbEligibilityService`'s reference-data cache)
- `ThrottlerModule` (60 req / 60s window; override per-route with `@Throttle()`)
- `RedisModule` (global, inject `RedisService` to access the ioredis client)
- `APP_GUARD`: `JwtAuthGuard`, then `DoeReadOnlyGuard`, then `AdcAccessGuard`, then `ThrottlerGuard` (order matters — the DoE and ADC guards read `request.user`)
- `APP_INTERCEPTOR`: `ResponseTransformInterceptor`
- `APP_FILTER`: `HttpExceptionFilter`

### Testing Patterns

Unit tests mock Mongoose models via `getModelToken(ModelName.name)`:

```ts
providers: [MyService, { provide: getModelToken(User.name), useValue: mockUserModel }];
```

E2E tests use `supertest` against a full NestJS app bootstrapped in `beforeAll`.

## Environment Variables

Required variables (see `.env` for dev defaults):

| Variable                                                   | Purpose                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGO_URI`                                                | MongoDB server/cluster connection (single physical connection, no db name)                                                                                                                                                                                                                               |
| `MONGO_DB_NAME`                                            | Main app database name (default connection)                                                                                                                                                                                                                                                              |
| `DIGITIZATION_DB_NAME`                                     | Digitization database name (reuses the default connection via `useDb`, connection name `'digitization_db'`)                                                                                                                                                                                              |
| `REDIS_URL`                                                | Redis for BullMQ and OTP storage                                                                                                                                                                                                                                                                         |
| `JWT_SECRET` / `JWT_REFRESH_SECRET`                        | Token signing                                                                                                                                                                                                                                                                                            |
| `AWS_BUCKET_NAME` / `AWS_DIGITIZATION_BUCKET_NAME`         | S3 buckets                                                                                                                                                                                                                                                                                               |
| `RECAPTCHA_SECRET_KEY`                                     | reCAPTCHA v3 (set `RECAPTCHA_SKIP_DEV=true` locally)                                                                                                                                                                                                                                                     |
| `OTP_TTL_SECONDS`                                          | OTP expiry in Redis                                                                                                                                                                                                                                                                                      |
| `OTP_VERIFIED_TTL_SECONDS`                                 | Optional (default 1800). How long a passed `mobile-verify` / `email-verify` OTP stays usable by a form submit (web/cop-registration)                                                                                                                                                                     |
| `OTP_DAILY_CAP`                                            | Optional (default 10). Most `mobile-verify` / `email-verify` OTPs one caller IP can have sent to one contact in 24 hours (they go to contacts with no account)                                                                                                                                           |
| `OTP_DAILY_CONTACT_CAP`                                    | Optional (default 30). Most `mobile-verify` / `email-verify` OTPs one contact can receive in 24 hours from all callers together (limits flooding one inbox or number from many IPs)                                                                                                                      |
| `COP_EMAIL_FROM`                                           | Optional (default `outreach@cityfinance.in`). Sender of the 2 Community of Practitioners emails (web/cop-registration);  must be an allowed sender on the SMTP account                                                                                                                                    |
| `OTP_FORCE_REAL_DELIVERY`                                  | Set `true` in dev/staging to send real OTPs (random code + actual SMS/email) without flipping `NODE_ENV`                                                                                                                                                                                                 |
| `CLIENT_URL` / `WHITELISTED_DOMAINS`                       | CORS origins                                                                                                                                                                                                                                                                                             |
| `BANK_ACCOUNT_ENCRYPTION_KEY` / `BANK_ACCOUNT_HASH_SECRET` | `xvi-fc` ULB bank-account encryption/hashing (`module/xvi-fc/ulb/bank-account`)                                                                                                                                                                                                                          |
| `MANUAL_REVIEW_NOTIFY_EMAIL`                               | Fixed inbox emailed when a ULB requests manual review of a failed OCR validation (`module/xvi-fc/ulb/annual_accounts`)                                                                                                                                                                                   |
| `XVIFC_REMINDER_CRONS_ENABLED`                             | Master on/off switch for the 3 dwell-time/summary crons in `module/xvi-fc/common/reminders` — must be exactly `'true'` for their scheduled runs to fire; manual triggers bypass this flag regardless of its value. Does not gate `FormReturnedNotificationService`, which is event-triggered, not a cron |
| `ADMIN_ACTION_PIN_HASH`                                    | bcrypt hash of the shared 6-digit admin security PIN (`npm run hash:admin-pin`, hidden prompt). Required to add/remove a State-wise document exemption (`xvi-fc/common/services/admin-action-pin.service.ts`): unset → those changes are refused (503); 5 wrong PINs in 15 min lock that admin out for 15 min (Redis). Wrong PIN is 422, never 403 |
| `CRON_EMAIL_BCC`                                           | BCC'd only on the weekly state summary cron email (`module/xvi-fc/common/reminders/weekly-state-summary.service.ts`) so the team can monitor what's actually being sent. Not applied to the ULB in-progress reminder, the STATE review digest, or any other email (OTP, manual-review decisions, etc.)   |
