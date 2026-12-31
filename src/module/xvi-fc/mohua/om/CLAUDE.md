# MoHUA Office Memorandum (OM)

One OM per claim letter the SO verified (claim letter at status 5, READY, not abandoned, not superseded). The OM is
MoHUA's recommendation to the Department of Expenditure to release the installment for the letter's ULBs; MoHUA sends
the generated PDF through e-Office for signature and uploads the signed PDF back.

## Data

- `xvifc_om_ulbs` (`schemas/xvi-fc/mohua/om-ulb.schema.ts`): one row per ULB of a verified letter, copied from the
  claim letter's ULB rows by `copyClaimLetterUlbsToOm` (`om-ulbs.helper.ts`) inside the SO's approve transaction
  (`mohua/claim-letters` `approve()`). Generate stamps `om` on them. The unique `{state, year, installment, ulbId}`
  index is the OM lock. A letter verified before this collection existed gets its rows on Generate (same helper, no
  backfill script needed). Nothing deletes these rows: a ULB that already holds one from another letter (stale data)
  makes the approve a 409 naming the ULBs and that letter (`findOmUlbsHeldElsewhere`), read only on that failure.
- `xvifc_oms` (`schemas/xvi-fc/mohua/om.schema.ts`): status DRAFT (MoHUA filling the boxes) → GENERATED → SIGNED_UPLOADED.
  One per claim letter (unique). On Generate it gets `sequence` (per State + year) and `refNo` `OM/<STATE>/<FY>/<n>`,
  and `content` is frozen. Downloads print the SO's `document` (or, for an OM never edited, the frozen `content`); no
  file is stored.
- The claim-letter detail (`mohua/claim-letters` `getClaimLetter`) also reads `xvifc_oms`: its `om` field is the letter's
  generated/issued OM (`{ status, refNo }`, null for none or a draft), so the letter page shows "OM generated" and View OM
  instead of Generate OM.
- `xvifc_om_logs`: GENERATED / DOCUMENT_EDITED (with the document `before` and `after`) / SIGNED_UPLOADED rows.
- A SIGNED_UPLOADED OM feeds "Recommended to DoE" on the MoHUA Overview and State page (`mohua/claim-letters`
  `recommendedToDoe`, from the OM's `totalAmount` and `ulbCount`). Generated-only OMs do not count.

## Content

`om-content.builder.ts` builds the OM from the claim letter's own full document
(`ClaimLetterDocumentService.buildFullDocument`): rows A-K are the letter's compliance rows, printed as plain text
(the letter's own letter-detail boxes are dropped). Fixed text (letterhead, address, signatory, addressee) is in
`om.constants.ts`. The year allocation printed is the State's **basic** grant from `grantAllocation`.

## The download: one PDF

`GET :omId/pdf` returns one PDF (Generate itself returns the editor view): the OM, then the claim letter's ULB lists (rows J and K), then its
annexures (Elected Body, GTC, Unspent Declaration, ATR... - formjson 26 `meta.mergeDocuments`).

- The ULB lists (eligible / ineligible) are frozen in `content.ulbLists` on Generate and drawn on landscape pages with
  the claim letter's own column widths and alignment (`claim-letter-annexure-columns.helpers.ts`, shared with its
  .docx), followed by a note (`OM_ULB_LISTS_FOOTNOTE`, frozen with them). "₹" prints as "Rs." (the PDF's standard fonts have no rupee sign). The editor view leaves them out. An OM
  generated before they were frozen prints without them.
- `om-pdf.service.ts` draws the OM with `pdfkit` in the claim letter's .docx layout (A4, 1" margins, Times 12pt / 11pt
  tables, bordered tables whose header repeats on each page). There is no Word version: the server has no
  Word-to-PDF converter.
- The annexures are never looked up again in the State forms. They are the pages of the letter's stored
  `finalClaimPdf` (frozen at submit, what the SO verified) after its signed covering letter's pages (`signedClaimFile`,
  also frozen), appended with `pdf-lib` (`OmService.loadAnnexures`).
- A letter submitted before the final PDF existed has no `finalClaimPdf`: its OM is issued alone (logged). An
  unreadable stored PDF is a 422.

## Editing the OM (TS-1515)

The SO edits the whole OM text in the portal's editor (TipTap JSON in `document`), as a draft and after Generate,
until the signed copy is uploaded. "No." and "Dated" appear in it as locked `omField` chips (filled in the boxes).
Until the first edit `document` is null and the editor view builds it from the content (`om-document.builder.ts`):
live for a draft, frozen once generated.

- `PUT letter/:claimLetterId/document { document, revision }` saves it (keyed by letter, since a draft may have no OM
  row yet: the first save creates it). `om-document.sanitizer.ts` allowlists the editor's nodes, marks and
  attributes (unknown node / too deep / over 150 KB -> 400; unknown mark or attribute, non-http(s)/mailto link, odd
  colour or size -> dropped). The write is a compare-and-set on `documentRevision` (stale, or another tab created
  the draft row first -> 409) and is logged as DOCUMENT_EDITED in the same transaction; an unchanged document writes
  nothing.
- `POST letter/:claimLetterId/document/reset { revision }` puts the system OM back, logged the same way. A draft then
  stores `document: null`, so the system OM keeps following the letter until Generate; a generated OM stores the
  system OM built from its frozen content.
- Generate keeps a draft's edited `document` (and its revision); with no edits it seeds the system OM. Its write is
  pinned on the draft's revision, so an edit saved while Generate runs is a 409, not overwritten. A draft edit is not
  refreshed if the letter's figures change before Generate - the SO's text wins.
- `PUT :omId/signed-file?documentRevision=n` (the revision of the PDF that was signed; the editor view and history rows
  carry it) is a 409 if the OM was edited since, so the signed copy and the OM the portal prints match. Without the
  parameter it is not checked.
- Once SIGNED_UPLOADED both are a 409.
- `GET :omId/pdf` prints `document` with `om-document-pdf.renderer.ts` (own line layout over pdfkit: Times/Courier,
  marks, lists, quote, code, tables with repeated header rows; a row taller than a page splits into rows at
  paragraph boundaries; a merged (rowspan) cell prints in its first row only, the cells beside it keep their columns),
  then the ULB lists and annexures as before. An OM generated before editing existed has `document: null` and prints
  from `content` with the old layout until its first edit.
- The portal opens the editor read-only when a generated OM is reached from "View OM"; it is editable on the Generate
  OM page (draft, and straight after Generate). That is a UI rule - the API accepts edits until the signed upload.

The card asked to lock State / ref / ULB list / amounts; the user chose full editing instead. The ULB-list pages and
annexures after the OM are never editable.

## Boxes

Only the "No." (`omNumber`, the e-Office file number) is required; "Dated" (`omDate`) defaults to today (IST).
`OM_FIELDS` is in the shape the portal's inline letter boxes read. Drafts autosave through `PATCH .../draft`;
once generated the boxes can no longer change (the upsert hits the one-OM-per-letter index → 409); the OM's text can,
see above.

## Access

Reads: MoHUA / DoE (read-only) / ADMIN (`isMohuaViewScope`). Writes: `ISSUE_OFFICE_MEMORANDUM` + MoHUA scope
(`assertReviewerAccess`); DoE writes are blocked globally by `DoeReadOnlyGuard`.

## History

`GET history/:yearId/:installment` lists every GENERATED and SIGNED_UPLOADED OM; the UI labels them **Generated** and
**Issued**. `issuedOn` is the OM's own "Dated" (`omDate`, printed on the signed copy) and is null until the signed
copy is uploaded; `allocation` is the State's installment allocation (basic + performance, halved, the Claims &
Submissions figure) next to `totalAmount`, the amount claimed.

## Not built yet

DoE status (dropped from the history until DoE tracking exists), excluding cities from an OM (an OM always covers
every ULB on its letter), moving the claim letter past 5. MoHUA's return of a verified letter (5 -> 6), when built,
must delete that letter's `xvifc_om_ulbs` rows, or its ULBs can never be approved again this installment.
