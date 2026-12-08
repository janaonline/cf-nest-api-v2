# Admin Form Actions

Portal Admin (ADMIN scope) actions on a ULB's form, e.g. returning a submitted SLB to the ULB when the ULB asks
(offline). Which actions a form offers is config in `formjsons.adminWorkflow`; what is safe and how it is written is
code, in one adapter per form. Read [docs/adr/0001-config-driven-admin-actions.md](docs/adr/0001-config-driven-admin-actions.md)
before changing either side, and [docs/adr/0002-bulk-admin-actions.md](docs/adr/0002-bulk-admin-actions.md) before
changing the bulk path.

## Layout

- `admin-form-actions.controller.ts` - `xvi-fc/admin/form-actions`: `GET :yearId/forms` (forms with at least one valid
  action, each with its action views + `fromStatuses` for the list's bulk button), `GET :formId/:yearId/ulbs` (list +
  counts + `statusLabels`; each row's `blockedReason` disables its checkbox; sortField `lastUpdatedAt` | `ulbName` |
  `formStatus`, the SLB adapter defaults to newest update first, 10 a page), `GET :formId/:yearId/ulb/:ulbId` (status,
  `availableActions`, `blockedActions` with a reason, `history`), `POST :formId/:yearId/ulb/:ulbId` (run one action),
  `GET :formId/:yearId/bulk-preview?action=&stateId=` (a State's eligible and excluded ULBs) and
  `POST :formId/:yearId/bulk` (one action on up to 1000 ULBs). The ADMIN check is in the service, like the
  manual-review routes.
- `admin-form-actions.service.ts` - the generic flow. POST order: validate remark / requested-by against the action's
  rules (400) -> transaction: re-read the record, check `expectedStatus` and `fromStatuses` (409), refuse a record
  with no State (409: the guard and the claim-letter check both need it; the detail lists the action as blocked),
  `touchClaimUndoGuard`, the adapter's `getBlockReason` (409), the adapter's `applyAction` (409 if its status-pinned
  write matched nothing) -> after commit, `notifyUlb`. A Mongo write conflict (a ULB submit at the same moment) is also
  409. Conflicts are 409, never 403 (a 403 logs the frontend out).
- Bulk (`performBulk`, ADR 0002): the same checks per ULB, but a ULB that fails is skipped with its reason instead of a
  409, and the rest are written. ULBs are grouped by their form's State and written in chunks of 200, one transaction
  each (guard once, one lock query, one `bulkWrite` + `insertMany`). A chunk whose write matched less, hit a write
  conflict, or found the State's claim guard busy (the guard's `ConflictException`) rolls back alone, its ULBs marked
  "changed at the same moment". Every log row carries the request's `batchId`. Emails go after commit, one per ULB;
  names are looked up last, and a failed lookup leaves them blank rather than losing the committed results.
- `../../common/admin-workflow/` - the config side, shared with any service that shows a form's status label:
  `admin-workflow.types.ts` (action allowlist, adapter interface, `ADMIN_FORM_ACTION_ADAPTERS` token),
  `admin-workflow-config.helpers.ts` (read-time parser; also the formjson DTO's shape check),
  `admin-workflow-config.service.ts` (`getStatusLabels`, `getStatusLabelResolver`, `getActions`).
- Adapters live with their form: SLB's is `ulb/slb/services/slb-admin-action.adapter.ts`, registered in this module's
  `ADMIN_FORM_ACTION_ADAPTERS` factory.

## Config (`formjsons.adminWorkflow`, per design year + formId)

```json
{
  "statusLabels": { "4": "Returned" },
  "actions": [{ "action": "RETURN_TO_ULB", "label": "Return to ULB", "fromStatuses": [8], "toStatus": 4,
    "confirmText": "...", "remark": { "label": "...", "minLength": 10, "maxLength": 200 },
    "requestedBy": { "label": "Requested by", "minLength": 3, "maxLength": 200 }, "notifyUlb": true }]
}
```

- Validated on every read: unknown types, statuses outside the adapter's limits, bad lengths or labels are logged once
  per process and skipped. Inactive entries are checked too (then left out). Missing or invalid config means no
  actions and default labels; a failed lookup also gives default labels (actions still fail closed).
- The formjson DTO runs the same shape check on API saves, but not the per-form From/To limits (only adapters know
  them): an entry outside them saves, and is logged and skipped on read.
- `statusLabels` is read by every SLB status display (SLB GET + list, `GET xvi-fc/form-status`, MoHUA ULB forms, State
  dashboard CSV), so a label change needs no deploy.
- The formjson is Redis-cached with no TTL: after a Compass edit run `DELETE xvi-fc/admin/cache/form-json`.

## Adding a form

Write its adapter (limits, record lookup, guard, status-pinned write + log row, history, email), export it from the
form's module and add it to the factory here, then add the config. Config alone never enables a form.

## Known gaps

- No undo of an admin action, single or bulk.
- A bulk request takes at most 1000 ULBs, enough for the largest State; the UI sends a State-wide list in one request.
- An admin action's email uses the neutral `form-returned-for-correction` template; the State gets no email.
