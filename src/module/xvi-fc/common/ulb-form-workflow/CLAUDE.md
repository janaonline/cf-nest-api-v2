# ULB form workflow engine

Shared status transitions for ULB forms. The decision record and safety rules S1-S6 are in
[docs/adr/0001-ulb-form-workflow-engine.md](docs/adr/0001-ulb-form-workflow-engine.md).

- `ulb-form-workflow.actions.ts`: the only transitions (`from`, `to`, actor stage, lock rule, refusal wording).
- `ulb-form-workflow.service.ts`: `run` (one action, one transaction), `runBulkPmuApprove`, `refusal` (read-only "why
  not") and `load`.
- `ulb-form-workflow.types.ts`: the adapter interface and the `ULB_FORM_WORKFLOW_ADAPTERS` token. Adapters write and
  read their own logs (`writeLogs`, `historyLogs`); the PMU undo check and the status history both read `historyLogs` (the history passes `skipUndoMarkers`).
- `ulb-form-workflow-adapters.module.ts`: the one adapter list, imported by PMU review and `common/form-history`. Kept
  out of `XviFcCommonModule`, which the form modules import.
- `ulb-form-workflow.constants.ts`: masking for ULB/State users (PMU shown as MoHUA, D4), the national wording PMU and
  MoHUA see (`getNationalUlbStatusLabel`: 8 Pending PMU Review only when the form's gate needs PMU, 15 Approved by PMU,
  14 Returned by PMU), the per-viewer
  pick between the two (`ulbFormStatusLabelFor`, `logStageFor`, `logActorFor`), `pmuReturnInfo` and the 409 message.

Adapters live with their forms: `ulb/annual_accounts/annual-account-workflow.adapter.ts` (30, 31),
`ulb/bank-account/bank-account-workflow.adapter.ts` (33) and `ulb/dur/dur-workflow.adapter.ts` (36). PFMS
`ONCE_EVER` records have no lock year: the engine takes the guard of every active cycle year for them (ADR 0001, S3).

To add a form, write an adapter and add it to the factory in `ulb-form-workflow-adapters.module.ts`. Don't add
form-specific branches to the engine.
