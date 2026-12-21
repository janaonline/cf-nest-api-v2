# PMU review of ULB forms

PMU approves (8 -> 15), returns (8 -> 14) or undoes (15/14 -> 8) AFS, PFS, PFMS and DUR after the State approves
them. Why and the rules: [docs/adr/0001-pmu-review-of-ulb-forms.md](docs/adr/0001-pmu-review-of-ulb-forms.md). Writes
go through the engine in `common/ulb-form-workflow`.

Routes under `xvi-fc/pmu/ulb-forms`. GETs need `REVIEW_STATE_SUBMISSIONS_PMU`: `forms` and `ulb/...` are open to PMU,
MoHUA, DoE and admins, the worklist to PMU and admins. POSTs need `APPROVE_STATE_SUBMISSIONS_PMU` and PMU scope: a
Portal Admin can view but not decide (the admin reviewer bypass of the State-form review does not apply here).

- `GET forms/:yearId`: the forms switched on, i.e. their gate includes 15. Drives the UI's form filter.
- `GET worklist/:yearId`: one form's rows, plus `canApprove` (drives bulk approve) and `asOf` (read time). `status`
  takes 2/3/4/12 and the PMU stages, defaulting to 8; the summary counts only 8/15/14/5+7/16. `exemptionStatus`
  (5/6/7) adds the form's exemption requests as rows, read from `xvifc_eligibility_exemptions` through `$unionWith`
  (a ULB with a request may have no form record); such rows have `status: null`. `stateApprovedAt` is set only for a
  State approval, and rows without the sorted date go last. Each row carries the census and SB codes (search
  matches both) and the claim letter holding the ULB that year (id, State, stage). Inactive and ineligible ULBs are
  left out.
- `GET ulb/:ulbId/:yearId`: per form the status, State and PMU decisions, pickable documents, permissions and
  `blockedReasons`. The content itself comes from each form's own GET.
- `POST :formId/:id/approve|return|undo`: the body carries `expectedStatus`, the status the page showed; approve and
  return also carry `expectedStateDecidedAt` (the State approval time shown, or null). A return also needs a remark
  (10-500 characters after trimming) and, on AFS/PFS, `docIds`; if the form json can't be read the return is a 503.
- `POST bulk-approve`: `ids` (at most 1,000) or `selectAllMatching` + `excludeIds`, never both; at most 5,000
  approved per request, plus `listedAt` (the worklist's `asOf` when the selection began): forms the State approved
  after it are skipped (a form at 8 with no approval date counts as listed), and so are once-ever records from a year
  whose PMU review is off. Throttled to 10 a minute.

A form whose gate doesn't include 15 gets 409 `PMU_REVIEW_OFF_MESSAGE` on every POST.

The worklist's status pill opens the form's status history from the shared `GET xvi-fc/form-history/ulb/:formId/:id`
(`common/form-history`), not a PMU route, so other roles' pages can use it too.
