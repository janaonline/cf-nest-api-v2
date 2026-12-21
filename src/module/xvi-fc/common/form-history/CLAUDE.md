# Form status history

Read-only "how did this form get here" timelines for any role's table, in one page shape (`entries`, newest first,
`hasMore`, `nextCursor`). The UI's `shared/status-history/` pill and dialog render both kinds.

- `GET xvi-fc/form-history/:form/:stateId/:yearId`: the 5 State forms (`StateFormHistoryService`), from their own
  history collections. PMU, MoHUA, DoE and admins. `installment` is required for GTC and Devolution Formula.
- `GET xvi-fc/form-history/ulb/:formId/:id`: one ULB form record (AFS 30, PFS 31, PFMS 33, DUR 36;
  `UlbFormHistoryService`), from its log rows through the workflow adapters' `historyLogs`. Access is
  `assertCanViewUlbForm` (common/utils): the ULB its own forms, State reviewers their State's ULBs (Review ULB
  Submissions), MoHUA/DoE/PMU with the read permission every national subrole holds, admins. ULB and State users
  read PMU's steps as MoHUA (`ulbFormStatusLabelFor`, `logStageFor`). Status-12 stubs have no log rows.

Both read as a journey, not as stored statuses (`state-form-history.util.ts`):
- The title is the step taken (`historyStepLabel`). Every return reads "Returned for Correction", 8 reads "Approved by
  State", and 15 reads "Approved by PMU" (MoHUA review for ULB and State readers).
- The actor pill comes from the status, not the stored stage alone. The SO (`'SO'`) is 16, and 5 reached from 15 or
  written by the claim letter on a ULB form. MoHUA's own decision is 6 or 7. A State form's undo is PMU's.
- An undo is one entry (`undo: true`) naming the status the form went back to, in table wording. Its marker row
  (status 10) is left out in the query, so pages stay exact.
- ULB and State readers still see PMU and the SO as MoHUA.

The ULB route is declared before the State route on purpose: `:form/:stateId/:yearId` would otherwise take
`ulb/...` and fail its form enum. Both share the paging in `state-form-history.util.ts` (page 20, max 50, cursor
`<ISO>_<ObjectId>` read as "strictly older") and `FormHistoryPageQueryDto`. Neither returns names, IPs, browsers or
documents; a return reason shows only on returned statuses.

No ADRs exist for this module: it reads existing collections and decides nothing.
