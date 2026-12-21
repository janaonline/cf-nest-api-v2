# Bank Account (PFMS, formId 33)

One record per ULB and year, or one per ULB for good when formjson config `submissionScope` is `ONCE_EVER` (the
`{ulb}` partial unique index). The account number is encrypted, and a hash is kept for duplicate checks.

## Status writes

- Submit: a first submit upserts. A resubmit is allowed only while the ULB may edit (`canUlbSubmitForm`: 1/2/4/6/14/16),
  pinned on the status read. Over a State, PMU or SO decision it is a 409.
- The State's decide is pinned on 3; its undo status check is a 409, worded for State users. The State's undo
  (8 -> 3) runs through `common/ulb-form-workflow` (`bank-account-workflow.adapter.ts`) and is refused while the ULB
  is in any claim letter. `ONCE_EVER` records look up locks across all years.
- `currentFormStatusLabel` is stored in the masked wording (14 "Returned by MoHUA", 15 "Under Review by MoHUA").
  History rows keep the masked label too, and readers mask PMU's actor for ULB and State users.
- PMU, MoHUA and DoE can read the history.
