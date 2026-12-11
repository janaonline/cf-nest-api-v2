import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { PDFDocument } from 'pdf-lib';
import { OM_STATUS } from 'src/schemas/xvi-fc/mohua/om.schema';
import { OmService } from './om.service';

/** Mongoose chain: every builder returns the chain, `.exec()` resolves `result`. */
function q<T>(result: T) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'sort', 'lean', 'session']) chain[m] = jest.fn().mockReturnValue(chain);
  chain['exec'] = jest.fn().mockResolvedValue(result);
  return chain;
}

const letterId = new Types.ObjectId();
const stateId = new Types.ObjectId();
const yearId = new Types.ObjectId();
const omId = new Types.ObjectId();
const user = { _id: new Types.ObjectId().toString(), role: 'MoHUA', scope: 'MOHUA' } as never;

const letter = () => ({
  _id: letterId,
  state: stateId,
  year: yearId,
  installment: 1,
  batchNumber: 1,
  revision: 2,
  currentFormStatus: 5,
  isAbandoned: false,
  ulbCount: 2,
  financialSummary: { currentSelectedClaim: 60_000_000 },
});

/** A blank PDF with `pages` pages. */
async function pdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  return Buffer.from(await doc.save());
}

async function pageCount(buffer: Buffer): Promise<number> {
  return (await PDFDocument.load(buffer)).getPageCount();
}

const fullDocument = {
  refNo: 'CL/TR/2026-27/1-1',
  stateName: 'Tripura',
  designYearLabel: '2026-27',
  installment: 1,
  counts: { stateUlbTotal: 21 },
  letter: { compliance: [] },
  annexure: { title: 'Annexure', columns: [], lists: [] },
  rowsByList: { ELIGIBLE: [], INELIGIBLE: [] },
};

const omContent = { stateName: 'Tripura', installment: 1, designYearLabel: '2026-27' };
const editedDoc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Edited' }] }] };

describe('OmService', () => {
  let omModel: {
    findOne: jest.Mock;
    find: jest.Mock;
    findOneAndUpdate: jest.Mock;
    updateOne: jest.Mock;
    countDocuments: jest.Mock;
  };
  let omLogModel: { create: jest.Mock };
  let omUlbModel: { countDocuments: jest.Mock; insertMany: jest.Mock; updateMany: jest.Mock };
  let batchModel: { findOne: jest.Mock; find: jest.Mock; findById: jest.Mock };
  let batchUlbModel: { find: jest.Mock };
  let stateModel: { findById: jest.Mock; find: jest.Mock };
  let yearModel: { findById: jest.Mock };
  let grantAllocationModel: { findOne: jest.Mock; find: jest.Mock };
  let documentService: { buildFullDocument: jest.Mock };
  let pdfService: { render: jest.Mock };
  let s3Service: { getPdfBufferFromS3: jest.Mock };
  let normalizer: { normalizeInboundFileInfo: jest.Mock };
  let fileTokens: { signFileUrlForSession: jest.Mock };
  let session: {
    startTransaction: jest.Mock;
    commitTransaction: jest.Mock;
    abortTransaction: jest.Mock;
    endSession: jest.Mock;
  };
  let service: OmService;

  beforeEach(async () => {
    omModel = {
      findOne: jest
        .fn()
        .mockReturnValue(
          q({ _id: omId, claimLetter: letterId, status: OM_STATUS.DRAFT, omNumber: 'F-1/2026', omDate: '2026-11-04' }),
        ),
      find: jest.fn().mockReturnValue(q([])),
      findOneAndUpdate: jest.fn().mockReturnValue(q({ _id: omId })),
      updateOne: jest.fn().mockReturnValue(q({ matchedCount: 1 })),
      countDocuments: jest.fn().mockResolvedValue(3),
    };
    omLogModel = { create: jest.fn().mockResolvedValue([]) };
    omUlbModel = {
      countDocuments: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(2) }),
      insertMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockReturnValue(q({ modifiedCount: 2 })),
    };
    batchModel = {
      findOne: jest.fn().mockReturnValue(q(letter())),
      find: jest.fn().mockReturnValue(q([])),
      // The stored final claim PDF: the 1-page signed letter followed by 2 annexure pages.
      findById: jest
        .fn()
        .mockReturnValue(
          q({ finalClaimPdf: { file: { path: 'final.pdf' } }, signedClaimFile: { path: 'signed.pdf' } }),
        ),
    };
    batchUlbModel = { find: jest.fn().mockReturnValue(q([])) };
    stateModel = { findById: jest.fn().mockReturnValue(q({ code: 'TR' })), find: jest.fn().mockReturnValue(q([])) };
    yearModel = { findById: jest.fn().mockReturnValue(q({ year: '2026-27' })) };
    grantAllocationModel = {
      findOne: jest.fn().mockReturnValue(q({ basic: 650_000_000 })),
      find: jest.fn().mockReturnValue(q([])),
    };
    documentService = { buildFullDocument: jest.fn().mockResolvedValue(fullDocument) };
    pdfService = { render: jest.fn().mockResolvedValue(await pdf(2)) };
    const files: Record<string, Buffer> = { 'final.pdf': await pdf(3), 'signed.pdf': await pdf(1) };
    s3Service = { getPdfBufferFromS3: jest.fn((path: string) => Promise.resolve(files[path])) };
    normalizer = { normalizeInboundFileInfo: jest.fn() };
    fileTokens = { signFileUrlForSession: jest.fn().mockReturnValue('https://signed/om.pdf') };
    session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    service = new OmService(
      omModel as never,
      omLogModel as never,
      omUlbModel as never,
      batchModel as never,
      batchUlbModel as never,
      stateModel as never,
      yearModel as never,
      grantAllocationModel as never,
      documentService as never,
      pdfService as never,
      s3Service as never,
      normalizer as never,
      fileTokens as never,
      { startSession: jest.fn().mockResolvedValue(session) } as never,
    );
  });

  describe('generate', () => {
    it('numbers the OM, freezes its content and stamps every ULB of the letter, in one transaction', async () => {
      await service.generate(String(letterId), user, '1.2.3.4', 'jest');

      const [filter, update] = omModel.findOneAndUpdate.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
      ];
      // Pinned on the draft's revision, so an edit saved while Generate ran is not overwritten.
      expect(filter).toEqual({ claimLetter: letterId, status: OM_STATUS.DRAFT, documentRevision: { $in: [0, null] } });
      expect(update.$set).toMatchObject({
        status: OM_STATUS.GENERATED,
        omNumber: 'F-1/2026',
        sequence: 4,
        refNo: 'OM/TR/2026-27/4',
        ulbCount: 2,
        totalAmount: 60_000_000,
      });
      // The editable document is seeded from the frozen content.
      expect(update.$set.document).toMatchObject({ type: 'doc' });
      expect(omUlbModel.updateMany).toHaveBeenCalledWith(
        { claimLetter: letterId, om: null },
        { $set: { om: omId } },
        { session },
      );
      expect(omLogModel.create).toHaveBeenCalledWith([expect.objectContaining({ om: omId, action: 'GENERATED' })], {
        session,
      });
      expect(session.commitTransaction).toHaveBeenCalled();
      // Generate opens the editor; the PDF is downloaded separately.
      expect(pdfService.render).not.toHaveBeenCalled();
    });

    it('needs the OM No., and only for a letter the SO verified', async () => {
      omModel.findOne.mockReturnValue(q({ _id: omId, status: OM_STATUS.DRAFT, omNumber: '  ' }));
      await expect(service.generate(String(letterId), user)).rejects.toThrow(BadRequestException);

      batchModel.findOne.mockReturnValue(q(null));
      await expect(service.generate(String(letterId), user)).rejects.toThrow(NotFoundException);
      expect(session.startTransaction).not.toHaveBeenCalled();
    });

    it("keeps the draft's edited document", async () => {
      omModel.findOne.mockReturnValue(
        q({ _id: omId, status: OM_STATUS.DRAFT, omNumber: 'F-1/2026', document: editedDoc, documentRevision: 3 }),
      );

      await service.generate(String(letterId), user);

      const [, update] = omModel.findOneAndUpdate.mock.calls[0] as [unknown, { $set: Record<string, unknown> }];
      expect(update.$set.document).toEqual(editedDoc);
      expect(update.$set).not.toHaveProperty('documentRevision');
    });

    it('returns the issued OM again, with its edited document, without writing', async () => {
      const content = { stateName: 'Tripura', installment: 1, designYearLabel: '2026-27' };
      omModel.findOne.mockReturnValue(
        q({ _id: omId, status: OM_STATUS.GENERATED, content, document: editedDoc, documentRevision: 3 }),
      );

      const view = await service.generate(String(letterId), user);

      expect(view).toMatchObject({ status: OM_STATUS.GENERATED, document: editedDoc, documentRevision: 3 });
      expect(session.startTransaction).not.toHaveBeenCalled();
    });

    it('refuses (409), not 500, when an edit saved while Generate ran causes a write conflict', async () => {
      const chain = q(null);
      (chain['exec'] as jest.Mock).mockRejectedValue({ code: 112 });
      omModel.findOneAndUpdate.mockReturnValue(chain);

      await expect(service.generate(String(letterId), user)).rejects.toThrow(ConflictException);
      expect(session.abortTransaction).toHaveBeenCalled();
    });

    it("aborts when some of the letter's ULBs are already in another OM", async () => {
      omUlbModel.updateMany.mockReturnValue(q({ modifiedCount: 1 }));

      await expect(service.generate(String(letterId), user)).rejects.toThrow(ConflictException);
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('downloadPdf', () => {
    const issued = (extra: Record<string, unknown> = {}) =>
      q({
        _id: omId,
        claimLetter: letterId,
        status: OM_STATUS.GENERATED,
        omNumber: 'F-1',
        omDate: '2026-11-04',
        content: omContent,
        ...extra,
      });

    it("returns one PDF: the OM's pages, then the claim letter's annexures without its signed covering letter", async () => {
      omModel.findOne.mockReturnValue(issued());

      const file = await service.downloadPdf(String(omId));

      // 2 OM pages + (3 final-PDF pages - 1 signed-letter page).
      expect(await pageCount(file.buffer)).toBe(4);
      expect(pdfService.render).toHaveBeenCalledWith(omContent, null);
    });

    it('prints the edited document when there is one, with the OM boxes', async () => {
      omModel.findOne.mockReturnValue(issued({ document: editedDoc }));

      await service.downloadPdf(String(omId));

      expect(pdfService.render).toHaveBeenCalledWith(omContent, {
        document: editedDoc,
        values: { omNumber: 'F-1', omDate: '2026-11-04' },
      });
    });

    it('issues the OM alone for a letter that has no stored final PDF', async () => {
      omModel.findOne.mockReturnValue(issued());
      batchModel.findById.mockReturnValue(q({ finalClaimPdf: null, signedClaimFile: { path: 'signed.pdf' } }));

      expect(await pageCount((await service.downloadPdf(String(omId))).buffer)).toBe(2);
    });

    it('refuses (422) when the stored annexures cannot be read', async () => {
      omModel.findOne.mockReturnValue(issued());
      s3Service.getPdfBufferFromS3.mockResolvedValue(Buffer.from('not a pdf'));

      await expect(service.downloadPdf(String(omId))).rejects.toThrow(UnprocessableEntityException);
    });
  });

  describe('saveDocument', () => {
    const stored = (extra: Record<string, unknown> = {}) =>
      q({ _id: omId, status: OM_STATUS.GENERATED, content: {}, document: editedDoc, documentRevision: 2, ...extra });
    const changed = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'New point' }] }] };

    beforeEach(() => omModel.updateOne.mockReturnValue(q({ matchedCount: 1, modifiedCount: 1 })));

    it('writes the edit on the revision the page edited and logs it with before/after, in one transaction', async () => {
      omModel.findOne.mockReturnValue(stored());

      const saved = await service.saveDocument(
        String(omId),
        { document: changed, revision: 2 },
        user,
        '1.2.3.4',
        'jest',
      );

      expect(saved).toEqual({ documentRevision: 3, document: changed });
      const [filter, update] = omModel.updateOne.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
      ];
      expect(filter).toMatchObject({ claimLetter: letterId, status: OM_STATUS.GENERATED, documentRevision: 2 });
      expect(update.$set).toMatchObject({ document: changed, documentRevision: 3 });
      expect(omLogModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ om: omId, action: 'DOCUMENT_EDITED', before: editedDoc, after: changed })],
        { session },
      );
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('writes nothing for an unchanged document', async () => {
      omModel.findOne.mockReturnValue(stored());

      const saved = await service.saveDocument(String(letterId), { document: editedDoc, revision: 2 }, user);

      expect(saved.documentRevision).toBe(2);
      expect(session.startTransaction).not.toHaveBeenCalled();
    });

    it('refuses (409) a stale revision, before or during the write', async () => {
      omModel.findOne.mockReturnValue(stored());
      await expect(service.saveDocument(String(letterId), { document: changed, revision: 1 }, user)).rejects.toThrow(
        ConflictException,
      );

      omModel.updateOne.mockReturnValue(q({ matchedCount: 0, modifiedCount: 0 }));
      await expect(service.saveDocument(String(letterId), { document: changed, revision: 2 }, user)).rejects.toThrow(
        ConflictException,
      );
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(omLogModel.create).not.toHaveBeenCalled();
    });

    it('refuses (409) once the signed OM is uploaded', async () => {
      omModel.findOne.mockReturnValue(stored({ status: OM_STATUS.SIGNED_UPLOADED }));

      await expect(service.saveDocument(String(letterId), { document: changed, revision: 2 }, user)).rejects.toThrow(
        ConflictException,
      );
    });

    it('saves a draft never saved before by creating its OM row, and resets a draft to the live system OM', async () => {
      omModel.findOne.mockReturnValue(q(null));
      omModel.updateOne.mockReturnValue(q({ matchedCount: 0, modifiedCount: 0, upsertedId: omId }));

      const saved = await service.saveDocument(String(letterId), { document: changed, revision: 0 }, user);

      expect(saved.documentRevision).toBe(1);
      const [filter, update, options] = omModel.updateOne.mock.calls[0] as [
        Record<string, unknown>,
        { $setOnInsert: Record<string, unknown> },
        { upsert: boolean },
      ];
      expect(filter).toMatchObject({
        claimLetter: letterId,
        status: OM_STATUS.DRAFT,
        documentRevision: { $in: [0, null] },
      });
      expect(update.$setOnInsert).toMatchObject({ state: stateId, year: yearId, installment: 1 });
      expect(options.upsert).toBe(true);
      expect(omLogModel.create).toHaveBeenCalledWith([expect.objectContaining({ om: omId, after: changed })], {
        session,
      });

      omModel.findOne.mockReturnValue(
        q({ _id: omId, status: OM_STATUS.DRAFT, omNumber: 'F-1', document: changed, documentRevision: 1 }),
      );
      omModel.updateOne.mockReturnValue(q({ matchedCount: 1, modifiedCount: 1 }));
      const reset = await service.resetDocument(String(letterId), { revision: 1 }, user);
      expect(reset.document).toMatchObject({ type: 'doc' });
      expect(reset.document).not.toEqual(changed);
      // A reset draft stores no document, so the system OM keeps following the letter until Generate.
      const [, resetUpdate] = omModel.updateOne.mock.calls[1] as [unknown, { $set: Record<string, unknown> }];
      expect(resetUpdate.$set.document).toBeNull();
    });

    it('saves into a draft row a box save created meanwhile, instead of a false 409', async () => {
      omModel.findOne.mockReturnValueOnce(q(null)).mockReturnValueOnce(q({ _id: omId }));
      omModel.updateOne.mockReturnValue(q({ matchedCount: 1, modifiedCount: 1, upsertedId: null }));

      const saved = await service.saveDocument(String(letterId), { document: changed, revision: 0 }, user);

      expect(saved.documentRevision).toBe(1);
      expect(omLogModel.create).toHaveBeenCalledWith([expect.objectContaining({ om: omId })], { session });
    });

    it('stores the system OM when a generated OM is reset (its content is frozen)', async () => {
      const generatedContent = (await service.getEditor(String(letterId))).content;
      omModel.findOne.mockReturnValue(
        q({
          _id: omId,
          status: OM_STATUS.GENERATED,
          content: { ...generatedContent, ulbLists: undefined },
          document: changed,
          documentRevision: 2,
        }),
      );

      await service.resetDocument(String(letterId), { revision: 2 }, user);

      const [, update] = omModel.updateOne.mock.calls[0] as [unknown, { $set: Record<string, unknown> }];
      expect(update.$set.document).toMatchObject({ type: 'doc' });
    });

    it('clears a draft on reset even when its stored text equals the system OM', async () => {
      omModel.findOne.mockReturnValue(q({ _id: omId, status: OM_STATUS.DRAFT, document: null, documentRevision: 1 }));
      const system = (await service.getEditor(String(letterId))).document;
      omModel.findOne.mockReturnValue(q({ _id: omId, status: OM_STATUS.DRAFT, document: system, documentRevision: 1 }));

      const reset = await service.resetDocument(String(letterId), { revision: 1 }, user);

      expect(reset.documentRevision).toBe(2);
      const [, update] = omModel.updateOne.mock.calls[0] as [unknown, { $set: Record<string, unknown> }];
      expect(update.$set.document).toBeNull();
    });

    it('refuses (409), not 500, when a concurrent save of the same OM causes a write conflict', async () => {
      omModel.findOne.mockReturnValue(stored());
      omModel.updateOne.mockReturnValue({ exec: jest.fn().mockRejectedValue({ code: 112 }) });

      await expect(service.saveDocument(String(letterId), { document: changed, revision: 2 }, user)).rejects.toThrow(
        ConflictException,
      );
      expect(session.abortTransaction).toHaveBeenCalled();
    });

    it('refuses (409) when another tab created the draft OM first', async () => {
      omModel.findOne.mockReturnValue(q(null));
      omModel.updateOne.mockReturnValue({ exec: jest.fn().mockRejectedValue({ code: 11000 }) });

      await expect(service.saveDocument(String(letterId), { document: changed, revision: 0 }, user)).rejects.toThrow(
        ConflictException,
      );
    });

    it('refuses (400) a document with a node the editor does not have', async () => {
      omModel.findOne.mockReturnValue(stored());
      const bad = { type: 'doc', content: [{ type: 'iframe' }] };

      await expect(service.saveDocument(String(letterId), { document: bad, revision: 2 }, user)).rejects.toThrow(
        BadRequestException,
      );
      expect(omModel.updateOne).not.toHaveBeenCalled();
    });
  });

  describe('saveDraft', () => {
    it('refuses to edit an OM that is no longer a draft', async () => {
      omModel.updateOne.mockReturnValue({ exec: jest.fn().mockRejectedValue({ code: 11000 }) });

      await expect(service.saveDraft(String(letterId), { omNumber: 'F-2' }, user)).rejects.toThrow(ConflictException);
    });
  });

  describe('uploadSignedFile', () => {
    it('refuses (409) a signed copy of a PDF downloaded before the OM was last edited', async () => {
      omModel.findOne.mockReturnValue(
        q({ _id: omId, status: OM_STATUS.GENERATED, content: {}, signedFile: null, documentRevision: 3 }),
      );
      normalizer.normalizeInboundFileInfo.mockReturnValue({ file: { path: 'oms/signed.pdf' }, errors: [] });

      await expect(
        service.uploadSignedFile(String(omId), { path: 'oms/signed.pdf' } as never, user, undefined, undefined, 2),
      ).rejects.toThrow(ConflictException);
      expect(omModel.updateOne).not.toHaveBeenCalled();

      omModel.updateOne.mockReturnValue(q({ matchedCount: 0 }));
      await expect(
        service.uploadSignedFile(String(omId), { path: 'oms/signed.pdf' } as never, user, undefined, undefined, 3),
      ).rejects.toThrow(ConflictException);
      expect((omModel.updateOne.mock.calls[0] as [Record<string, unknown>])[0]).toMatchObject({ documentRevision: 3 });
      expect(omLogModel.create).not.toHaveBeenCalled();
    });

    it('saves the signed PDF and marks the OM signed', async () => {
      const issued = {
        _id: omId,
        claimLetter: letterId,
        state: stateId,
        status: OM_STATUS.GENERATED,
        content: {},
        signedFile: null,
      };
      omModel.findOne.mockReturnValue(q(issued));
      normalizer.normalizeInboundFileInfo.mockReturnValue({ file: { path: 'oms/signed.pdf' }, errors: [] });

      await service.uploadSignedFile(String(omId), { path: 'oms/signed.pdf' } as never, user);

      expect(normalizer.normalizeInboundFileInfo).toHaveBeenCalledWith(
        { path: 'oms/signed.pdf' },
        null,
        expect.objectContaining({ allowedExtensions: ['pdf'], maxSizeKb: 5 * 1024 }),
      );
      expect((omModel.updateOne.mock.calls[0] as [unknown, { $set: Record<string, unknown> }])[1].$set).toMatchObject({
        status: OM_STATUS.SIGNED_UPLOADED,
        signedFile: { path: 'oms/signed.pdf' },
      });
    });

    it('rejects a file that is not a valid PDF', async () => {
      omModel.findOne.mockReturnValue(q({ _id: omId, status: OM_STATUS.GENERATED, content: {}, signedFile: null }));
      normalizer.normalizeInboundFileInfo.mockReturnValue({ file: null, errors: [{ message: 'PDF only' }] });

      await expect(service.uploadSignedFile(String(omId), {} as never, user)).rejects.toThrow(BadRequestException);
    });
  });

  describe('history', () => {
    const yearOid = new Types.ObjectId();
    const om = (status: string) => ({
      _id: omId,
      claimLetter: letterId,
      state: stateId,
      year: yearOid,
      status,
      omNumber: '1234',
      omDate: '2026-11-12',
      refNo: 'OM/TR/2026-27/1',
      ulbCount: 4,
      totalAmount: 130_000_000,
      content: { claimLetterRefNo: 'CL/TR/2026-27/1-1' },
      signedFile: null,
      generatedAt: new Date('2026-11-10T05:00:00Z'),
    });

    it("shows the State's installment allocation next to the amount claimed, and no DoE status", async () => {
      omModel.find.mockReturnValue(q([om(OM_STATUS.GENERATED)]));
      grantAllocationModel.find.mockReturnValue(
        q([{ stateId, yearId: yearOid, basic: 600_000_000, performance: 400_000_000 }]),
      );

      const [row] = await service.history(String(yearOid), 1);

      expect(row).toMatchObject({ totalAmount: 130_000_000, allocation: 500_000_000 });
      expect(row).not.toHaveProperty('doeStatus');
    });

    it('dates an OM issued only once its signed copy is back, with the "Dated" printed on it', async () => {
      omModel.find.mockReturnValue(q([om(OM_STATUS.GENERATED), om(OM_STATUS.SIGNED_UPLOADED)]));

      const [generated, issued] = await service.history(String(yearOid), 1);

      expect(generated.issuedOn).toBeNull();
      expect(issued.issuedOn).toBe('2026-11-12');
      expect(issued.allocation).toBeNull();
    });
  });
});
