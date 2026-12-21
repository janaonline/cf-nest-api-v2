# DUR (Detailed Utilisation Report, formId 36)

One form per ULB and year in `xvifc_dur_forms`, with OCR-validated document slots (`DUR_VALIDATION_QUEUE`).

## Status writes

- The upload slot, submit and the State's decide are pinned on the status read; a miss is a 409. Slot writes only
  land while the form is in `ULB_EDITABLE_STATUS_IDS`. The upload, submit and undo status checks are 409 too (a
  stale page reaches them), worded for ULB/State users.
- `DUR_RETURNED_STATUSES` (4, 14, 16, 6): at these, a file uploaded before the return (State, PMU or MoHUA decision)
  can be replaced without the usual replacement limit.
- The State's undo (8 -> 3) runs through `common/ulb-form-workflow` (`dur-workflow.adapter.ts`) and is refused while
  the ULB is in any claim letter.
- At 14 (Returned by MoHUA) the form stays at 14 while the ULB re-uploads, and submit takes it back to the State (3).
  ULB and State users see PMU as MoHUA. PMU, MoHUA and DoE can read the history.
