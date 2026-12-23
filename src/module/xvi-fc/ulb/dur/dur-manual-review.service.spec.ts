import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { DurManualReviewService } from './dur-manual-review.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { DUR_FIRST_ATTEMPT_MESSAGE } from 'src/common/utils/manual-review-cooldown.util';

/** Mimics a Mongoose query chain — `.select()`/`.lean()` are no-ops that return the same
 *  chain object, `.exec()` resolves to the given value, regardless of call order. */
function mockQuery<T>(result: T) {
  const query: Record<string, unknown> = { exec: () => Promise.resolve(result) };
  query.select = () => query;
  query.lean = () => query;
  return query;
}

describe('DurManualReviewService.getManualReviewQueue', () => {
  let service: DurManualReviewService;
  let mockDurModel: { aggregate: jest.Mock };
  let mockFileTokenService: { signFileUrl: jest.Mock };

  const adminUser: AuthUser = { _id: 'admin-1', role: 'ADMIN', scope: 'ADMIN' } as AuthUser;

  beforeEach(() => {
    mockDurModel = { aggregate: jest.fn().mockReturnValue(mockQuery([{ data: [], totalCount: [] }])) };
    mockFileTokenService = { signFileUrl: jest.fn().mockReturnValue('https://signed.example.com/s3/path.pdf') };

    service = new DurManualReviewService(
      mockDurModel as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      mockFileTokenService as any,
      {} as any,
    );
  });

  it('rejects non-ADMIN users', async () => {
    const stateUser: AuthUser = { _id: 'user-2', role: 'STATE', scope: 'STATE' } as AuthUser;

    await expect(service.getManualReviewQueue({ page: 1, pageSize: 20 }, stateUser)).rejects.toThrow(
      'Only ADMIN users may view the manual-review queue',
    );
  });

  it('returns the paginated shape from the aggregation result, signing filePath into a fileUrl', async () => {
    const row = { durId: 'dur-1', ulbName: 'Test ULB', docId: 'tiedGrant', filePath: 's3/path.pdf' };
    mockDurModel.aggregate.mockReturnValue(mockQuery([{ data: [row], totalCount: [{ count: 1 }] }]));

    const result = await service.getManualReviewQueue({ page: 1, pageSize: 20 }, adminUser);

    expect(result).toEqual({
      total: 1,
      page: 1,
      pageSize: 20,
      rows: [
        { durId: 'dur-1', ulbName: 'Test ULB', docId: 'tiedGrant', fileUrl: 'https://signed.example.com/s3/path.pdf' },
      ],
    });
  });

  it('returns an empty page when nothing is pending', async () => {
    const result = await service.getManualReviewQueue({ page: 1, pageSize: 20 }, adminUser);

    expect(result).toEqual({ total: 0, page: 1, pageSize: 20, rows: [] });
  });
});

describe('DurManualReviewService.decideManualReview', () => {
  let service: DurManualReviewService;
  let mockDurModel: { findById: jest.Mock; updateOne: jest.Mock };
  let mockUserModel: { findById: jest.Mock };
  let mockManualReviewRequestModel: { findOneAndUpdate: jest.Mock; create: jest.Mock };
  let mockUploadHistoryModel: { updateOne: jest.Mock };
  let mockDurService: { getProcessingStatus: jest.Mock };

  const adminUser: AuthUser = { _id: '507f1f77bcf86cd799439099', role: 'ADMIN', scope: 'ADMIN' } as AuthUser;

  const DUR_ID = '507f1f77bcf86cd799439014';

  const durWithDocSlot = (docSlotOverrides: Record<string, unknown> = {}) => ({
    _id: DUR_ID,
    ulb: '507f1f77bcf86cd799439011',
    design_year: '507f1f77bcf86cd799439013',
    documents: [
      {
        docId: 'tiedGrant',
        currentUpload: { ocrInfo: { isManualReviewRequested: true }, uploadId: 'upload-1' },
        manualReviewDecision: null,
        manualReviewRejectionCount: 0,
        ...docSlotOverrides,
      },
    ],
  });

  beforeEach(() => {
    mockDurModel = { findById: jest.fn(), updateOne: jest.fn() };
    mockUserModel = { findById: jest.fn().mockReturnValue(mockQuery({ name: 'Admin User' })) };
    mockManualReviewRequestModel = {
      findOneAndUpdate: jest.fn().mockResolvedValue({ _id: 'request-1' }),
      create: jest.fn().mockResolvedValue(undefined),
    };
    mockUploadHistoryModel = { updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    mockDurService = { getProcessingStatus: jest.fn().mockResolvedValue({}) };

    service = new DurManualReviewService(
      mockDurModel as any,
      {} as any,
      mockUserModel as any,
      mockManualReviewRequestModel as any,
      mockUploadHistoryModel as any,
      mockDurService as any,
      {} as any,
      {} as any,
    );
  });

  it('rejects a second decision on a document that has already been decided', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithDocSlot({ manualReviewDecision: { status: 'APPROVED' } })));

    await expect(
      service.decideManualReview(DUR_ID, 'tiedGrant' as any, { decision: 'RETURNED' } as any, adminUser),
    ).rejects.toThrow('This manual review request has already been decided.');

    expect(mockDurModel.updateOne).not.toHaveBeenCalled();
  });

  it('rejects with a conflict when a concurrent decision already landed between the read and the write', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithDocSlot()));
    mockDurModel.updateOne.mockResolvedValue({ matchedCount: 0 });

    await expect(
      service.decideManualReview(DUR_ID, 'tiedGrant' as any, { decision: 'APPROVED' } as any, adminUser),
    ).rejects.toThrow(ConflictException);
  });

  it('applies the decision when the document is still undecided', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithDocSlot()));
    mockDurModel.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

    await service.decideManualReview(DUR_ID, 'tiedGrant' as any, { decision: 'APPROVED' } as any, adminUser);

    expect(mockDurModel.updateOne).toHaveBeenCalledWith(
      { _id: DUR_ID, documents: { $elemMatch: { docId: 'tiedGrant', manualReviewDecision: null } } },
      expect.objectContaining({
        $set: expect.objectContaining({
          'documents.$.processingStatus': 'PASSED',
          // Same clean-up a validation PASS does.
          'documents.$.postRejectionAttemptsUsed': 0,
          'documents.$.uploadBlockedUntil': null,
        }),
      }),
    );
    expect(mockUploadHistoryModel.updateOne).toHaveBeenCalledWith(
      { uploadId: 'upload-1' },
      { $set: { processingStatus: 'PASSED' } },
    );
  });

  it('a RETURNED decision leaves the upload history row alone', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithDocSlot()));
    mockDurModel.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

    await service.decideManualReview(
      DUR_ID,
      'tiedGrant' as any,
      { decision: 'RETURNED', note: 'Wrong file' } as any,
      adminUser,
    );

    expect(mockUploadHistoryModel.updateOne).not.toHaveBeenCalled();
  });
});

describe('DurManualReviewService.requestManualReview', () => {
  let service: DurManualReviewService;
  let mockDurModel: { findById: jest.Mock; updateOne: jest.Mock };
  let mockManualReviewRequestModel: { create: jest.Mock };
  let mockDurService: {
    validateViewAccess: jest.Mock;
    assertNotBlockedByExemption: jest.Mock;
    assertCanUlbUpload: jest.Mock;
    getProcessingStatus: jest.Mock;
  };

  const DUR_ID = '507f1f77bcf86cd799439014';
  const ulbUser: AuthUser = {
    _id: '507f1f77bcf86cd799439098',
    role: 'ULB-EDITOR',
    scope: 'ULB',
    ulb: '507f1f77bcf86cd799439011',
  } as AuthUser;

  // 2 failed uploads in a row unless a test says otherwise: enough for a manual review request.
  const durWithUpload = (upload: Record<string, unknown>, failedUploadsInARow = 2) => ({
    _id: DUR_ID,
    ulb: '507f1f77bcf86cd799439011',
    design_year: '507f1f77bcf86cd799439013',
    currentFormStatus: 2,
    documents: [
      {
        docId: 'tiedGrant',
        currentUpload: { uploadId: 'upload-1', ocrInfo: { validationStatus: 'FAIL' }, ...upload },
        manualReviewDecision: null,
        failedUploadsInARow,
      },
    ],
  });

  beforeEach(() => {
    mockDurModel = { findById: jest.fn(), updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }) };
    mockManualReviewRequestModel = { create: jest.fn().mockResolvedValue(undefined) };
    mockDurService = {
      validateViewAccess: jest.fn().mockResolvedValue(undefined),
      assertNotBlockedByExemption: jest.fn().mockResolvedValue(undefined),
      assertCanUlbUpload: jest.fn(),
      getProcessingStatus: jest.fn().mockResolvedValue({}),
    };

    service = new DurManualReviewService(
      mockDurModel as any,
      {} as any,
      {} as any,
      mockManualReviewRequestModel as any,
      {} as any,
      mockDurService as any,
      {} as any,
      {} as any,
    );
  });

  it('rejects a FAIL before 2 failed uploads in a row, however often the same file was retried', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithUpload({ version: 3, retryValidationCount: 5 }, 1)));

    await expect(service.requestManualReview(DUR_ID, 'tiedGrant' as any, ulbUser)).rejects.toThrow(
      DUR_FIRST_ATTEMPT_MESSAGE,
    );
    expect(mockManualReviewRequestModel.create).not.toHaveBeenCalled();
  });

  it('rejects when the form is no longer ULB-editable', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithUpload({ version: 2 })));
    mockDurService.assertCanUlbUpload.mockImplementation(() => {
      throw new ForbiddenException('This form cannot be edited while its status is Under Review by State.');
    });

    await expect(service.requestManualReview(DUR_ID, 'tiedGrant' as any, ulbUser)).rejects.toThrow(ForbiddenException);
    expect(mockDurModel.updateOne).not.toHaveBeenCalled();
    expect(mockManualReviewRequestModel.create).not.toHaveBeenCalled();
  });

  it("rejects with 409 while the State's DUR exemption request is pending or approved", async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithUpload({ version: 2 })));
    mockDurService.assertNotBlockedByExemption.mockRejectedValue(new ConflictException('pending'));

    await expect(service.requestManualReview(DUR_ID, 'tiedGrant' as any, ulbUser)).rejects.toThrow(ConflictException);
    expect(mockDurService.assertNotBlockedByExemption).toHaveBeenCalledWith(
      '507f1f77bcf86cd799439011',
      '507f1f77bcf86cd799439013',
    );
    expect(mockManualReviewRequestModel.create).not.toHaveBeenCalled();
  });

  it('creates the request after 2 failed uploads in a row on an editable form', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithUpload({ version: 2 })));

    await service.requestManualReview(DUR_ID, 'tiedGrant' as any, ulbUser);

    expect(mockDurService.assertCanUlbUpload).toHaveBeenCalledWith(
      expect.objectContaining({ _id: DUR_ID }),
      'tiedGrant',
    );
    expect(mockManualReviewRequestModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ docId: 'tiedGrant', uploadId: 'upload-1', status: 'PENDING' }),
    );
  });
});

describe('DurManualReviewService.getDocumentDownload', () => {
  let service: DurManualReviewService;
  let mockDurModel: { findById: jest.Mock };
  let mockUploadHistoryModel: { findOne: jest.Mock };
  let mockManualReviewRequestModel: { findOne: jest.Mock };
  let mockS3Service: { getObjectStream: jest.Mock };

  const adminUser: AuthUser = { _id: 'admin-1', role: 'ADMIN', scope: 'ADMIN' } as AuthUser;
  const stateUser: AuthUser = { _id: 'user-2', role: 'STATE', scope: 'STATE' } as AuthUser;

  const DUR_ID = '507f1f77bcf86cd799439014';
  const fakeStream = { on: jest.fn(), pipe: jest.fn() };

  const uploadRecord = {
    file: { path: 's3/key/tiedGrant.pdf', originalName: 'tiedGrant.pdf', mimeType: 'application/pdf' },
  };

  const durWithDocSlot = (docSlotOverrides: Record<string, unknown> = {}) => ({
    _id: DUR_ID,
    documents: [{ docId: 'tiedGrant', currentUpload: { uploadId: 'upload-1' }, ...docSlotOverrides }],
  });

  beforeEach(() => {
    mockDurModel = { findById: jest.fn() };
    mockUploadHistoryModel = { findOne: jest.fn().mockReturnValue(mockQuery(uploadRecord)) };
    mockManualReviewRequestModel = { findOne: jest.fn().mockReturnValue(mockQuery(null)) };
    mockS3Service = { getObjectStream: jest.fn().mockResolvedValue(fakeStream) };

    service = new DurManualReviewService(
      mockDurModel as any,
      {} as any,
      {} as any,
      mockManualReviewRequestModel as any,
      mockUploadHistoryModel as any,
      {} as any,
      {} as any,
      mockS3Service as any,
    );
  });

  it('rejects non-ADMIN users', async () => {
    await expect(service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'upload-1', stateUser)).rejects.toThrow(
      ForbiddenException,
    );
    expect(mockUploadHistoryModel.findOne).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when the DUR form does not exist and no uploadId is supplied', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(null));

    await expect(service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, undefined, adminUser)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('throws NotFoundException when the document slot has no upload and no uploadId is supplied', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithDocSlot({ currentUpload: null })));

    await expect(service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, undefined, adminUser)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('throws NotFoundException when no upload-history row matches and the live document is on a different upload too', async () => {
    mockUploadHistoryModel.findOne.mockReturnValue(mockQuery(null));
    mockDurModel.findById.mockReturnValue(mockQuery(durWithDocSlot())); // currentUpload.uploadId is 'upload-1'

    await expect(service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'stale-upload', adminUser)).rejects.toThrow(
      NotFoundException,
    );
    expect(mockS3Service.getObjectStream).not.toHaveBeenCalled();
  });

  it('falls back to the live document when no history row exists yet but the uploadId is still the current one (pre-migration upload)', async () => {
    mockUploadHistoryModel.findOne.mockReturnValue(mockQuery(null));
    mockDurModel.findById.mockReturnValue(
      mockQuery(
        durWithDocSlot({
          currentUpload: {
            uploadId: 'upload-1',
            file: { path: 's3/key/live-fallback.pdf', originalName: 'live-fallback.pdf', mimeType: 'application/pdf' },
          },
        }),
      ),
    );

    const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'upload-1', adminUser);

    expect(mockS3Service.getObjectStream).toHaveBeenCalledWith('s3/key/live-fallback.pdf');
    expect(result.key).toBe('s3/key/live-fallback.pdf');
  });

  it("uses the manual-review request's own filePath for a superseded pre-history upload", async () => {
    mockUploadHistoryModel.findOne.mockReturnValue(mockQuery(null));
    mockManualReviewRequestModel.findOne.mockReturnValue(mockQuery({ filePath: 'custom/prefix/other-name.pdf' }));
    mockDurModel.findById.mockReturnValueOnce(mockQuery(durWithDocSlot()));

    const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'old-upload', adminUser);

    expect(result.key).toBe('custom/prefix/other-name.pdf');
    expect(mockDurModel.findById).toHaveBeenCalledTimes(1);
  });

  it('derives the S3 key only when the request has no filePath either', async () => {
    mockUploadHistoryModel.findOne.mockReturnValue(mockQuery(null));
    mockManualReviewRequestModel.findOne.mockReturnValue(mockQuery({ filePath: null }));
    mockDurModel.findById
      .mockReturnValueOnce(mockQuery(durWithDocSlot())) // loadDocSlot: live upload is 'upload-1', not 'old-upload'
      .mockReturnValueOnce(mockQuery({ ulb: 'ulb-1', design_year: 'year-1' }));

    const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'old-upload', adminUser);

    expect(result.key).toBe('xvi-fc/dur/ulb-1/year-1/tiedGrant/old-upload.pdf');
    expect(mockS3Service.getObjectStream).toHaveBeenCalledWith('xvi-fc/dur/ulb-1/year-1/tiedGrant/old-upload.pdf');
  });

  it('resolves a past (superseded) upload directly by uploadId, without touching the live DUR document', async () => {
    const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'old-upload-id', adminUser);

    expect(mockUploadHistoryModel.findOne).toHaveBeenCalledWith({
      durId: expect.anything(),
      docId: 'tiedGrant',
      uploadId: 'old-upload-id',
    });
    expect(mockDurModel.findById).not.toHaveBeenCalled();
    expect(mockS3Service.getObjectStream).toHaveBeenCalledWith('s3/key/tiedGrant.pdf');
    expect(result.key).toBe('s3/key/tiedGrant.pdf');
    expect(result.stream).toBe(fakeStream);
    expect(result.headers.contentType).toBe('application/pdf');
    expect(result.headers.contentDisposition).toContain('filename="tiedGrant.pdf"');
  });

  it('falls back to the document current upload when no uploadId is supplied', async () => {
    mockDurModel.findById.mockReturnValue(mockQuery(durWithDocSlot()));

    const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, undefined, adminUser);

    expect(mockDurModel.findById).toHaveBeenCalled();
    expect(mockUploadHistoryModel.findOne).toHaveBeenCalledWith({
      durId: expect.anything(),
      docId: 'tiedGrant',
      uploadId: 'upload-1',
    });
    expect(result.key).toBe('s3/key/tiedGrant.pdf');
  });

  it('serves the live current upload when no uploadId is supplied, even if history lags behind a same-ID re-upload', async () => {
    mockDurModel.findById.mockReturnValue(
      mockQuery(durWithDocSlot({ currentUpload: { uploadId: 'upload-1', file: { path: 's3/key/live-now.pdf' } } })),
    );
    mockManualReviewRequestModel.findOne.mockReturnValue(mockQuery({ filePath: 's3/key/older-request.pdf' }));

    const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, undefined, adminUser);

    expect(result.key).toBe('s3/key/live-now.pdf');
    expect(mockUploadHistoryModel.findOne).not.toHaveBeenCalled();
    expect(mockManualReviewRequestModel.findOne).not.toHaveBeenCalled();
  });

  describe('by requestId', () => {
    const REQUEST_ID = '507f1f77bcf86cd799439099';

    it("serves the file the request was raised on, not a reused upload ID's newer history row", async () => {
      mockManualReviewRequestModel.findOne.mockReturnValue(
        mockQuery({ uploadId: 'reused-id', filePath: 's3/key/original-request.pdf' }),
      );

      const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, undefined, adminUser, REQUEST_ID);

      expect(mockManualReviewRequestModel.findOne).toHaveBeenCalledWith({
        _id: expect.anything(),
        durId: expect.anything(),
        docId: 'tiedGrant',
      });
      expect(result.key).toBe('s3/key/original-request.pdf');
      expect(mockUploadHistoryModel.findOne).not.toHaveBeenCalled();
    });

    it('falls back to the history of its own upload when the request kept no filePath', async () => {
      mockManualReviewRequestModel.findOne.mockReturnValue(mockQuery({ uploadId: 'upload-7', filePath: null }));

      const result = await service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, undefined, adminUser, REQUEST_ID);

      expect(mockUploadHistoryModel.findOne).toHaveBeenCalledWith({
        durId: expect.anything(),
        docId: 'tiedGrant',
        uploadId: 'upload-7',
      });
      expect(result.key).toBe('s3/key/tiedGrant.pdf');
    });

    it('404s for a request of another form or document', async () => {
      mockManualReviewRequestModel.findOne.mockReturnValue(mockQuery(null));

      await expect(
        service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, undefined, adminUser, REQUEST_ID),
      ).rejects.toThrow(NotFoundException);
    });
  });

  it('wraps an S3 "not found" error as NotFoundException', async () => {
    mockS3Service.getObjectStream.mockRejectedValue({ name: 'NoSuchKey' });

    await expect(service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'upload-1', adminUser)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('wraps any other S3 error as a 500', async () => {
    mockS3Service.getObjectStream.mockRejectedValue(new Error('connection reset'));

    await expect(service.getDocumentDownload(DUR_ID, 'tiedGrant' as any, 'upload-1', adminUser)).rejects.toThrow(
      'Failed to initiate file download',
    );
  });
});

describe('DurManualReviewService manual-review history', () => {
  let service: DurManualReviewService;
  let mockManualReviewRequestModel: { aggregate: jest.Mock };
  let mockExcelService: { generateExcel: jest.Mock };
  let mockConfigService: { get: jest.Mock };
  let mockFileTokenService: { signFileUrl: jest.Mock };

  const adminUser: AuthUser = { _id: 'admin-1', role: 'ADMIN', scope: 'ADMIN' } as AuthUser;
  const stateUser: AuthUser = { _id: 'user-2', role: 'STATE', scope: 'STATE' } as AuthUser;

  beforeEach(() => {
    mockManualReviewRequestModel = { aggregate: jest.fn().mockReturnValue(mockQuery([{ data: [], totalCount: [] }])) };
    mockExcelService = { generateExcel: jest.fn().mockResolvedValue(Buffer.from('excel')) };
    mockConfigService = { get: jest.fn() };
    mockFileTokenService = { signFileUrl: jest.fn((path: string) => `https://signed.example.com/${path}`) };

    service = new DurManualReviewService(
      {} as any,
      {} as any,
      {} as any,
      mockManualReviewRequestModel as any,
      {} as any,
      {} as any,
      mockFileTokenService as any,
      {} as any,
      mockExcelService as any,
      mockConfigService as any,
    );
  });

  describe('listManualReviewRequestHistory', () => {
    it('rejects non-ADMIN users', async () => {
      await expect(service.listManualReviewRequestHistory({ page: 1, pageSize: 20 } as any, stateUser)).rejects.toThrow(
        'Only ADMIN users may view the manual-review history',
      );
    });

    it('returns the paginated shape, signing filePath into a fileUrl', async () => {
      const row = { durId: 'dur-1', ulbName: 'Test ULB', docId: 'tiedGrant', filePath: 's3/path.pdf' };
      mockManualReviewRequestModel.aggregate.mockReturnValue(mockQuery([{ data: [row], totalCount: [{ count: 1 }] }]));

      const result = await service.listManualReviewRequestHistory({ page: 1, pageSize: 20 } as any, adminUser);

      expect(result).toEqual({
        total: 1,
        page: 1,
        pageSize: 20,
        rows: [
          {
            durId: 'dur-1',
            ulbName: 'Test ULB',
            docId: 'tiedGrant',
            fileUrl: 'https://signed.example.com/s3/path.pdf',
          },
        ],
      });
    });
  });

  describe('getManualReviewHistoryStats', () => {
    it('rejects non-ADMIN users', async () => {
      await expect(service.getManualReviewHistoryStats({ range: 'all' } as any, stateUser)).rejects.toThrow(
        'Only ADMIN users may view the manual-review history',
      );
    });

    it('computes the overturn rate once enough requests are decided', async () => {
      mockManualReviewRequestModel.aggregate.mockReturnValue(
        mockQuery([{ received: 10, pending: 2, approved: 2, rejected: 6, over48hCount: 1, avgResponseHours: 12.345 }]),
      );

      const result = await service.getManualReviewHistoryStats({ range: 'all' } as any, adminUser);

      expect(result).toEqual({
        range: 'all',
        received: 10,
        pending: 2,
        approved: 2,
        rejected: 6,
        over48hCount: 1,
        avgResponseHours: 12.3,
        overturnRatePercent: 25,
        overturnRateWarning: false,
      });
    });

    it('returns zeroed/null stats when nothing matches', async () => {
      mockManualReviewRequestModel.aggregate.mockReturnValue(mockQuery([undefined]));

      const result = await service.getManualReviewHistoryStats({ range: 'today' } as any, adminUser);

      expect(result).toEqual({
        range: 'today',
        received: 0,
        pending: 0,
        approved: 0,
        rejected: 0,
        over48hCount: 0,
        avgResponseHours: null,
        overturnRatePercent: null,
        overturnRateWarning: false,
      });
    });
  });

  describe('dumpManualReviewHistoryToExcel', () => {
    it('rejects non-ADMIN users', async () => {
      await expect(service.dumpManualReviewHistoryToExcel({ page: 1, pageSize: 20 } as any, stateUser)).rejects.toThrow(
        'Only ADMIN users may view the manual-review history',
      );
    });

    it('builds the workbook with a signed file link and a portal OCR-log link', async () => {
      mockManualReviewRequestModel.aggregate.mockReturnValue(
        mockQuery([
          {
            ulbName: 'Test ULB',
            docId: 'tiedGrant',
            fileName: 'report.pdf',
            filePath: 's3/path.pdf',
            ocrJobId: 'job-42',
            status: 'APPROVED',
            requestedAt: '2024-01-01T00:00:00.000Z',
            dueAt: '2024-01-02T00:00:00.000Z',
            isBreached: false,
            decidedAt: '2024-01-01T12:00:00.000Z',
            decidedBy: { name: 'Admin User' },
            decisionNote: 'Looks fine',
          },
        ]),
      );

      await service.dumpManualReviewHistoryToExcel({ page: 1, pageSize: 20 } as any, adminUser);

      const [, rows] = mockExcelService.generateExcel.mock.calls[0];
      expect(rows).toEqual([
        expect.objectContaining({
          ulbName: 'Test ULB',
          docId: 'tiedGrant',
          fileUrl: 'https://signed.example.com/s3/path.pdf',
          ocrLogUrl: 'https://www.cityfinance.in/fc/ocr/dur?jobId=job-42',
          status: 'APPROVED',
          decidedBy: 'Admin User',
          decisionNote: 'Looks fine',
        }),
      ]);
    });

    it('leaves fileUrl/ocrLogUrl blank when there is no file path or OCR job', async () => {
      mockManualReviewRequestModel.aggregate.mockReturnValue(
        mockQuery([{ ulbName: 'Test ULB', docId: 'tiedGrant', status: 'PENDING' }]),
      );

      await service.dumpManualReviewHistoryToExcel({ page: 1, pageSize: 20 } as any, adminUser);

      const [, rows] = mockExcelService.generateExcel.mock.calls[0];
      expect(rows[0]).toEqual(expect.objectContaining({ fileUrl: '', ocrLogUrl: '' }));
    });
  });

  describe('getManualReviewRequestDetail', () => {
    it('rejects non-ADMIN users', async () => {
      await expect(service.getManualReviewRequestDetail('req-1', stateUser)).rejects.toThrow(
        'Only ADMIN users may view manual-review request details',
      );
    });

    it('returns the single request, signing filePath into a fileUrl', async () => {
      mockManualReviewRequestModel.aggregate.mockReturnValue(
        mockQuery([{ durId: 'dur-1', docId: 'tiedGrant', filePath: 's3/path.pdf', status: 'APPROVED' }]),
      );

      const result = await service.getManualReviewRequestDetail('507f1f77bcf86cd799439014', adminUser);

      expect(result).toEqual({
        durId: 'dur-1',
        docId: 'tiedGrant',
        status: 'APPROVED',
        fileUrl: 'https://signed.example.com/s3/path.pdf',
      });
    });

    it('throws NotFoundException when the request does not exist', async () => {
      mockManualReviewRequestModel.aggregate.mockReturnValue(mockQuery([]));

      await expect(service.getManualReviewRequestDetail('507f1f77bcf86cd799439014', adminUser)).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
