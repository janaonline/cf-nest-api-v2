# Annual Accounts (AFS 30, PFS 31)

One document per ULB, year and section (`sectionType` audited / unaudited), in `xvifc_annualaccounts`. Status lives in
`form_status_id` plus the text `form_status`; write both. History rows are keyed by the audited section's id.

## Status writes

- Every status write is pinned on the status it read, and a miss is a 409 (never 403). The status checks before those
  writes (undo, submit, upload, remove, an already-approved document) are 409 too, since a stale page reaches them.
  Uploads, removals and the IN_PROGRESS flip only land while the section is in `ULB_EDITABLE_STATUS_IDS`, so a PMU
  undo can't be overwritten.
- Submit needs a ULB user of the section's own ULB (`validateSubmitAccess`). It doesn't check
  `FINAL_SUBMIT_TO_STATE_DMA`, which no role holds.
- The State's undo (8 -> 3) runs through `common/ulb-form-workflow` (`annual-account-workflow.adapter.ts`): it is
  refused while the ULB is in any claim letter, and PMU must undo first once it has acted.

## PMU review (pmu/ulb-forms)

- At 14 (Returned by MoHUA) the ULB edits as after a State return. Only the documents PMU picked are RETURNED; the
  rest stay approved, so they can't be re-uploaded. `returnInfo` carries the remark, and submit clears `pmuDecision`.
- ULB and State users see PMU as MoHUA, in status labels, document decisions (`by`, from the decision's `stage`) and
  history. `GET :id` (details) sends decisions the same way: no IP, user agent or user id, and PMU only as `returnInfo`;
  `modifiedBy` (PMU's user id after a PMU action) only goes to readers who see PMU.
- The adapter refuses a PMU undo of a return while a discretionary exemption request is pending or approved.
