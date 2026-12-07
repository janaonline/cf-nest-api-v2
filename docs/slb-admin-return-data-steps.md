# SLB Portal Admin return - data steps

Run in each environment (dev, staging, prod) after the API and UI from `feat/slb-admin-return` are deployed there.

**Preferred: load through the API.**

- Formjson: the `adminWorkflow` block is in the `28Slb` entry of `xvifc-payload-26112026.json`. Send it with
  `PATCH form-json/:id` (prod SLB 2026-27 is `6a5e5b950a17952b86673dae`). The update clears that form's cache, so the
  cache step below is not needed. An API without this branch answers 400 ("property adminWorkflow should not exist")
  and writes nothing.
- Sidebar: `POST xvi-fc/side-menu`, first the "Review" group (`sequence: 45`, after Profile at 40), then
  "ULB Submissions" (`sequence: 10`, `parentId` = the group's new `_id`). The body uses `label`, not `name`, and takes
  no `_id` or `module`. The POST clears the side-menu cache; each environment gets its own `_id`s. Write down both
  `_id`s the POSTs return: the rollback needs them.

The Compass steps below are the fallback.
Rehearse on a throwaway local mongod first, never on perfect_prod. Start it as a single-node replica set
(`mongod --replSet rs0`, then `rs.initiate()` once): SLB submit and the return run in transactions, which a
standalone mongod refuses.

## 1. Config: `formjsons.adminWorkflow` for SLB (formId 32)

**Precheck** - `formjsons`, Filter / Project:

```json
{ "formId": 32 }
```

```json
{ "design_year": 1, "isActive": 1, "adminWorkflow": 1 }
```

Expect one active document per design year and no `adminWorkflow` yet. If there is no document for a year, SLB uses
its bundled fields and has no admin actions for that year: tell me before going on.

**Update** - `formjsons`, Update Many, Filter `{ "formId": 32 }`:

```json
{
  "$set": {
    "adminWorkflow": {
      "statusLabels": { "4": "Returned" },
      "actions": [
        {
          "action": "RETURN_TO_ULB",
          "label": "Return to ULB",
          "fromStatuses": [8],
          "toStatus": 4,
          "confirmText": "The ULB will be able to edit and resubmit this form. It is deemed approved again when they resubmit.",
          "remark": { "label": "Remark for the ULB", "minLength": 10, "maxLength": 200 },
          "requestedBy": { "label": "Requested by", "minLength": 3, "maxLength": 200 },
          "notifyUlb": true,
          "isActive": true
        }
      ]
    }
  }
}
```

**Then clear the cache** (Portal Admin token): `DELETE xvi-fc/admin/cache/form-json?formId=32`

**Postcheck**: `GET xvi-fc/admin/form-actions/67d7d136d3d038946a5239e9/forms` returns Service Level Benchmarks. If it
is empty, check the API log for `formjsons adminWorkflow (formId 32 ...)` warnings: an invalid entry is skipped.

To switch the action off later without a deploy: set `adminWorkflow.actions.0.isActive` to `false`, then clear the
cache again.

## 2. Admin sidebar: "Review" > "ULB Submissions"

**Precheck** - `sidemenus`, Filter / Sort:

```json
{ "module": "XVI-FC", "role": "ADMIN", "parentId": null }
```

```json
{ "year": 1, "sequence": 1 }
```

Note the design years listed and the top-level numbers. The rows below are for 2026-27 only and put the group at
`sequence: 45`, right after Profile (prod 2026-27: Overview 30, Profile 40, Automated 50 hidden, OCR Manual Review 60,
Support 70). If the numbers differ, or other years have an ADMIN menu, adjust before inserting.

**Insert** - `sidemenus`, Insert Document (same `_id`s in every environment):

```json
[
  {
    "_id": { "$oid": "6b080bb87e2b6118c37fb1c2" },
    "module": "XVI-FC",
    "role": "ADMIN",
    "year": { "$oid": "67d7d136d3d038946a5239e9" },
    "name": "Review",
    "icon": "bi bi-clipboard-check",
    "section": "top",
    "type": "group",
    "parentId": null,
    "featureKey": null,
    "routerLink": null,
    "isActive": true,
    "sequence": 45,
    "createdAt": { "$date": "2026-11-26T00:00:00.000Z" },
    "modifiedAt": { "$date": "2026-11-26T00:00:00.000Z" }
  },
  {
    "_id": { "$oid": "6b080bb87e2b6118c37fb1c3" },
    "module": "XVI-FC",
    "role": "ADMIN",
    "year": { "$oid": "67d7d136d3d038946a5239e9" },
    "name": "ULB Submissions",
    "icon": "bi bi-buildings",
    "section": "top",
    "type": "item",
    "parentId": { "$oid": "6b080bb87e2b6118c37fb1c2" },
    "featureKey": "ulb-submissions",
    "routerLink": null,
    "isActive": true,
    "sequence": 10,
    "createdAt": { "$date": "2026-11-26T00:00:00.000Z" },
    "modifiedAt": { "$date": "2026-11-26T00:00:00.000Z" }
  }
]
```

In an environment where the UI is not released yet, insert both rows with `"isActive": false` (a visible group with
a hidden child renders as a bare heading), and flip both to `true` on release.

**Then clear the cache**: `DELETE xvi-fc/admin/cache/side-menu?role=ADMIN`. The admin sees the item after reloading.

## Rollback

- `sidemenus`: delete the two rows, then clear the side-menu cache. Loaded through the API: the two `_id`s the POSTs
  returned in that environment. Loaded through Compass: `_id` `6b080bb87e2b6118c37fb1c2` and `6b080bb87e2b6118c37fb1c3`.
- `formjsons`: Update Many `{ "formId": 32 }` with `{ "$unset": { "adminWorkflow": "" } }`, then clear the form-json
  cache. Forms already returned stay at 4 (the ULB can still resubmit); their log rows stay.
