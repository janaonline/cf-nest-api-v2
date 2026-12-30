import { ConflictException, ForbiddenException } from '@nestjs/common';
import { DurService } from './dur.service';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { DUR_FORM_ID } from './constants/dur-form.constants';
import { ULB_EDITABLE_STATUS_IDS } from 'src/module/xvi-fc/common/utils/xvi-fc-form-status-access.util';

/** Mimics a Mongoose query chain — `.select()`/`.lean()` are no-ops, `.exec()` resolves the value. */
function mockQuery<T>(result: T) {
  const query: Record<string, unknown> = { exec: () => Promise.resolve(result) };
  query.select = () => query;
  query.lean = () => query;
  query.sort = () => query;
  return query;
}

describe('DurService', () => {
  let service: DurService;
  let mockDurModel: {
    findById: jest.Mock;
    findByIdAndUpdate: jest.Mock;
    findOne: jest.Mock;
    findOneAndUpdate: jest.Mock;
    updateOne: jest.Mock;
    deleteOne: jest.Mock;
  };
  let mockFormLogModel: { create: jest.Mock; find: jest.Mock };
  let mockUlbModel: { findById: jest.Mock; find: jest.Mock; aggregate: jest.Mock };
  let mockYearModel: { findById: jest.Mock };
  let mockUserModel: { findById: jest.Mock };
  let mockFormJsonService: { findActiveByDesignYearAndFormId: jest.Mock };
  let mockFormReturnedNotification: { notifyReturned: jest.Mock };
  let mockYearAccessService: { isFormExempt: jest.Mock };
  let mockExemptionResolverService: {
    resolveBulk: jest.Mock;
    resolveDiscretionaryForYear: jest.Mock;
    resolveDiscretionaryDisplay: jest.Mock;
    assertNoLiveDiscretionary: jest.Mock;
  };
  let mockUploadHistoryModel: { create: jest.Mock; updateOne: jest.Mock };
  let mockS3Service: { headObject: jest.Mock; getPdfBufferFromS3: jest.Mock; getPdfPageCountFromBuffer: jest.Mock };
  let mockDurQueue: { add: jest.Mock };
  let mockUlbEligibilityService: { assertUlbEligibleForGrantCycle: jest.Mock; getIneligibleUlbTypeIds: jest.Mock };
  let mockAdcModel: { find: jest.Mock };
  let mockWorkflow: { run: jest.Mock; load: jest.Mock; refusal: jest.Mock };
  const mockWorkflowAdapter = { formId: DUR_FORM_ID };

  const ulbId = '507f1f77bcf86cd799439001';
  const stateId = '507f1f77bcf86cd799439002';
  const durId = '507f1f77bcf86cd799439011';
  const designYearId = '507f1f77bcf86cd799439099';

  const stateUser: AuthUser = {
    _id: '507f1f77bcf86cd799439091',
    role: 'STATE',
    scope: Scope.STATE,
    state: stateId,
    xviFcSubrole: 'admin',
  } as AuthUser;
  const adminUser: AuthUser = {
    _id: '507f1f77bcf86cd799439092',
    role: 'ADMIN',
    scope: Scope.ADMIN,
  } as AuthUser;

  const baseDur = {
    _id: durId,
    ulb: ulbId,
    design_year: designYearId,
    currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE,
    currentFormStatusLabel: 'Under Review By State',
  };

  beforeEach(() => {
    mockDurModel = {
      findById: jest.fn(),
      findByIdAndUpdate: jest.fn(),
      findOne: jest.fn().mockReturnValue(mockQuery(null)),
      findOneAndUpdate: jest.fn().mockResolvedValue(undefined),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }),
    };
    mockFormLogModel = {
      create: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockReturnValue(mockQuery([])),
    };
    mockUlbModel = {
      findById: jest.fn().mockReturnValue(mockQuery({ state: stateId })),
      find: jest.fn().mockReturnValue(mockQuery([])),
      aggregate: jest.fn().mockReturnValue({ exec: () => Promise.resolve([{ data: [], totalCount: [], counts: [] }]) }),
    };
    mockYearModel = { findById: jest.fn().mockReturnValue(mockQuery({ _id: designYearId, year: '2026-27' })) };
    mockUserModel = { findById: jest.fn().mockReturnValue(mockQuery({ name: 'Reviewer' })) };
    mockFormJsonService = { findActiveByDesignYearAndFormId: jest.fn() };
    mockFormReturnedNotification = { notifyReturned: jest.fn().mockResolvedValue(undefined) };
    mockYearAccessService = { isFormExempt: jest.fn().mockResolvedValue(false) };
    mockExemptionResolverService = {
      resolveBulk: jest.fn().mockResolvedValue(new Map()),
      resolveDiscretionaryForYear: jest.fn().mockResolvedValue(new Map()),
      resolveDiscretionaryDisplay: jest.fn().mockResolvedValue({ exemptionStatus: null, exemptionMohuaRemarks: null }),
      assertNoLiveDiscretionary: jest.fn().mockResolvedValue(undefined),
    };
    mockUploadHistoryModel = {
      create: jest.fn().mockResolvedValue(undefined),
      updateOne: jest.fn().mockResolvedValue({}),
    };
    mockS3Service = {
      headObject: jest.fn().mockResolvedValue(undefined),
      getPdfBufferFromS3: jest.fn().mockResolvedValue(Buffer.from('pdf')),
      getPdfPageCountFromBuffer: jest.fn().mockResolvedValue(3),
    };
    mockDurQueue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };
    mockUlbEligibilityService = {
      assertUlbEligibleForGrantCycle: jest.fn().mockResolvedValue(undefined),
      getIneligibleUlbTypeIds: jest.fn().mockResolvedValue([]),
    };
    mockAdcModel = { find: jest.fn().mockReturnValue(mockQuery([])) };

    mockWorkflow = {
      run: jest.fn().mockResolvedValue({ toStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE }),
      load: jest.fn().mockResolvedValue(null),
      refusal: jest.fn().mockResolvedValue(null),
    };
    service = new DurService(
      mockDurModel as any,
      mockFormLogModel as any,
      mockUploadHistoryModel as any,
      mockUlbModel as any,
      mockYearModel as any,
      mockUserModel as any,
      mockS3Service as any,
      mockDurQueue as any,
      mockUlbEligibilityService as any,
      {} as any,
      mockFormJsonService as any,
      mockFormReturnedNotification as any,
      { signFileUrl: jest.fn().mockReturnValue('https://signed.example.com/file.pdf') } as any,
      mockYearAccessService as any,
      mockExemptionResolverService as any,
      mockAdcModel as any,
      mockWorkflow as any,
      mockWorkflowAdapter as any,
    );
  });

  describe('confirmUpload', () => {
    const ulbUser: AuthUser = {
      _id: '507f1f77bcf86cd799439093',
      role: 'ULB',
      scope: Scope.ULB,
      ulb: ulbId,
    } as AuthUser;

    const dto = {
      uploadId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      s3Key: `xvi-fc/dur/${ulbId}/${designYearId}/tiedGrant/f47ac10b-58cc-4372-a567-0e02b2c3d479.pdf`,
      ulbId,
      stateId,
      designYearId,
      docId: 'tiedGrant',
      financialYear: '2026-27',
      originalName: 'tied-grant.pdf',
      fileSize: 204800,
    };

    const emptyDur = {
      _id: durId,
      ulb: ulbId,
      design_year: designYearId,
      currentFormStatus: FORM_STATUS.NOT_STARTED,
      financialYear: null,
      documents: [
        { docId: 'tiedGrant', currentUpload: null },
        { docId: 'untiedGrant', currentUpload: null },
      ],
    };

    beforeEach(() => {
      mockDurModel.findOneAndUpdate.mockReturnValue(mockQuery({ _id: durId }));
      mockDurModel.findById.mockReturnValue(mockQuery(emptyDur));
    });

    it("refuses (409) while the State's DUR exemption request is pending or approved, before creating the form", async () => {
      mockExemptionResolverService.assertNoLiveDiscretionary.mockRejectedValue(new ConflictException('pending'));

      await expect(service.confirmUpload(dto as any, ulbUser, '127.0.0.1', 'jest')).rejects.toThrow(ConflictException);

      expect(mockExemptionResolverService.assertNoLiveDiscretionary).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        DUR_FORM_ID,
        expect.any(String),
      );
      expect(mockDurModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('creates a matching upload-history row alongside the document slot update', async () => {
      await service.confirmUpload(dto as any, ulbUser, '127.0.0.1', 'jest');

      expect(mockUploadHistoryModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          durId,
          ulb: ulbId,
          designYear: designYearId,
          docId: 'tiedGrant',
          uploadId: dto.uploadId,
          version: 1,
          versionLabel: 'v1',
          processingStatus: 'PROCESSING',
          file: expect.objectContaining({ path: dto.s3Key, originalName: 'tied-grant.pdf' }),
        }),
      );
    });

    it('enqueues the validation job after confirming the upload', async () => {
      await service.confirmUpload(dto as any, ulbUser, null, null);

      expect(mockDurQueue.add).toHaveBeenCalledWith(
        `dur-tiedGrant-${dto.uploadId}`,
        expect.objectContaining({ uploadId: dto.uploadId, docId: 'tiedGrant' }),
        expect.anything(),
      );
    });

    it('rejects an s3Key that does not match the expected upload path', async () => {
      await expect(
        service.confirmUpload(
          { ...dto, s3Key: 'xvi-fc/dur/some-other-ulb/x/tiedGrant/file.pdf' } as any,
          ulbUser,
          null,
          null,
        ),
      ).rejects.toThrow('Invalid s3Key for this upload');
    });

    const durWithPassedTied = (extra: Record<string, unknown>, passedReplacementsUsed: number) => ({
      ...emptyDur,
      currentFormStatus: FORM_STATUS.IN_PROGRESS,
      documents: [
        {
          docId: 'tiedGrant',
          processingStatus: 'PASSED',
          passedReplacementsUsed,
          currentUpload: { version: 1, uploadedAt: new Date(Date.now() - 60_000) },
        },
        { docId: 'untiedGrant', currentUpload: null },
      ],
      ...extra,
    });
    const savedCount = () =>
      mockDurModel.updateOne.mock.calls.find(([filter]) => filter.documents?.$elemMatch?.docId === 'tiedGrant')?.[1]
        .$set['documents.$.passedReplacementsUsed'];

    it('refuses to replace a passed document - it is locked once it passes', async () => {
      mockDurModel.findById.mockReturnValue(mockQuery(durWithPassedTied({}, 0)));

      await expect(service.confirmUpload(dto as any, ulbUser, null, null)).rejects.toThrow(
        /passed validation and is locked/,
      );
    });

    describe('replacing a passed document on a returned DUR', () => {
      const HOUR = 60 * 60 * 1000;
      const RETURNED = [
        ['the State', FORM_STATUS.RETURNED_BY_STATE],
        ['the SO', FORM_STATUS.RETURNED_BY_SO],
        ['MoHUA', FORM_STATUS.RETURNED_BY_MOHUA],
        ['PMU', FORM_STATUS.RETURNED_BY_PMU],
      ] as const;
      /** The tied file was uploaded 1 minute ago; `decidedMsAgo` puts the return before or after that. */
      const returnedDur = (status: number, decidedMsAgo: number, used: number) => {
        const decidedAt = new Date(Date.now() - decidedMsAgo);
        // Only a State return marks stateDecision RETURNED; the others leave the State's approval there.
        const byState = status === FORM_STATUS.RETURNED_BY_STATE;
        const byPmu = status === FORM_STATUS.RETURNED_BY_PMU;
        return durWithPassedTied(
          {
            currentFormStatus: status,
            // For a PMU return only pmuDecision is recent, so the count must read it.
            stateDecision: { status: byState ? 'RETURNED' : 'APPROVED', decidedAt: byPmu ? new Date(0) : decidedAt },
            mohuaDecision: byState || byPmu ? null : { status: 'RETURNED', decidedAt },
            pmuDecision: byPmu ? { status: 'RETURNED', decidedAt } : null,
          },
          used,
        );
      };
      const upload = (dur: unknown) => {
        mockDurModel.findById.mockReturnValue(mockQuery(dur));
        return service.confirmUpload(dto as any, ulbUser, null, null);
      };

      it.each(RETURNED)('counts from 1 for a file uploaded before %s returned it', async (_by, status) => {
        await upload(returnedDur(status, 0, 3));

        expect(savedCount()).toBe(1);
      });

      it.each(RETURNED)('allows 3 replacements after %s returned it, then refuses', async (_by, status) => {
        for (const used of [0, 1, 2]) {
          mockDurModel.updateOne.mockClear();
          await upload(returnedDur(status, HOUR, used));
          expect(savedCount()).toBe(used + 1);
        }

        mockUploadHistoryModel.create.mockClear();
        const refused = upload(returnedDur(status, HOUR, 3));
        await expect(refused).rejects.toBeInstanceOf(ConflictException);
        await expect(refused).rejects.toThrow(/replaced this file 3 times, which is the limit/);
        expect(mockUploadHistoryModel.create).not.toHaveBeenCalled();
      });

      it('does not count replacing a file that failed the checks', async () => {
        const dur = returnedDur(FORM_STATUS.RETURNED_BY_STATE, HOUR, 3);
        dur.documents[0] = { ...dur.documents[0], processingStatus: 'FAILED' } as (typeof dur.documents)[0];

        await upload(dur);

        expect(savedCount()).toBeUndefined();
      });

      it.each(RETURNED)(
        'saves the count only while the decisions it was read from are unchanged: %s',
        async (_by, status) => {
          const dur = returnedDur(status, HOUR, 1) as ReturnType<typeof returnedDur> &
            Record<'stateDecision' | 'mohuaDecision' | 'pmuDecision', { decidedAt: Date } | null>;

          await upload(dur);

          expect(mockDurModel.updateOne).toHaveBeenCalledWith(
            {
              _id: durId,
              currentFormStatus: { $in: ULB_EDITABLE_STATUS_IDS },
              'stateDecision.decidedAt': dur.stateDecision?.decidedAt,
              'mohuaDecision.decidedAt': dur.mohuaDecision?.decidedAt ?? null,
              'pmuDecision.decidedAt': dur.pmuDecision?.decidedAt ?? null,
              documents: {
                $elemMatch: { docId: 'tiedGrant', 'currentUpload.uploadId': null, processingStatus: 'PASSED' },
              },
            },
            expect.anything(),
          );
        },
      );

      it('returns 409 and saves nothing when the DUR was submitted and returned again during the upload', async () => {
        const returnedAgainAt = new Date();
        // As MongoDB would: a pinned date that is not the stored one matches nothing.
        mockDurModel.updateOne.mockImplementation((filter: Record<string, unknown>) => {
          const pinned = filter['stateDecision.decidedAt'];
          return Promise.resolve({ modifiedCount: pinned === undefined || pinned === returnedAgainAt ? 1 : 0 });
        });

        const result = upload(returnedDur(FORM_STATUS.RETURNED_BY_STATE, HOUR, 2));

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toThrow(/changed while your request was being processed/);
        expect(mockUploadHistoryModel.create).not.toHaveBeenCalled();
        expect(mockDurQueue.add).not.toHaveBeenCalled();
      });

      it('returns 409 and saves nothing when the DUR was submitted during the upload', async () => {
        // As MongoDB would: the DUR is now under review, so a filter on the editable statuses matches nothing.
        mockDurModel.updateOne.mockImplementation((filter: Record<string, unknown>) => {
          const pinned = (filter.currentFormStatus as { $in?: number[] } | undefined)?.$in;
          return Promise.resolve({
            modifiedCount: pinned?.includes(FORM_STATUS.UNDER_REVIEW_BY_STATE) === false ? 0 : 1,
          });
        });

        const result = upload(returnedDur(FORM_STATUS.RETURNED_BY_STATE, HOUR, 1));

        await expect(result).rejects.toBeInstanceOf(ConflictException);
        await expect(result).rejects.toThrow(/changed while your request was being processed/);
        expect(mockUploadHistoryModel.create).not.toHaveBeenCalled();
        expect(mockDurQueue.add).not.toHaveBeenCalled();
      });

      it.each([
        ['full limit for a file from before the return', FORM_STATUS.RETURNED_BY_STATE, 0, 3, 3],
        ['full limit for a file replaced before this limit existed', FORM_STATUS.RETURNED_BY_STATE, HOUR, 0, 3],
        ['what is left after 2 replacements', FORM_STATUS.RETURNED_BY_SO, HOUR, 2, 1],
        ['0 once the limit is used up', FORM_STATUS.RETURNED_BY_MOHUA, HOUR, 3, 0],
        ['0 while the DUR is not returned', FORM_STATUS.UNDER_REVIEW_BY_STATE, HOUR, 0, 0],
      ])('status response: %s', async (_case, status, decidedMsAgo, used, left) => {
        mockDurModel.findById.mockReturnValue(mockQuery(returnedDur(status, decidedMsAgo, used)));

        const result = await service.getProcessingStatus(durId, adminUser);

        expect(result.passedReplacementsLimit).toBe(3);
        expect(result.documents[0].passedReplacementsLeft).toBe(left);
      });
    });

    it('writes the slot only while it is unchanged since the checks (compare-and-set)', async () => {
      await service.confirmUpload(dto as any, ulbUser, null, null);

      expect(mockDurModel.updateOne).toHaveBeenCalledWith(
        {
          _id: durId,
          currentFormStatus: { $in: ULB_EDITABLE_STATUS_IDS },
          'stateDecision.decidedAt': null,
          'mohuaDecision.decidedAt': null,
          'pmuDecision.decidedAt': null,
          documents: { $elemMatch: { docId: 'tiedGrant', 'currentUpload.uploadId': null, processingStatus: null } },
        },
        expect.anything(),
      );
    });

    it('returns 409 and writes no history or job when the slot changed meanwhile (e.g. validation passed it)', async () => {
      mockDurModel.updateOne.mockImplementation((filter: Record<string, any>) =>
        Promise.resolve({ modifiedCount: filter.documents?.$elemMatch ? 0 : 1 }),
      );

      const result = service.confirmUpload(dto as any, ulbUser, null, null);
      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toThrow(/changed while your request was being processed/);
      expect(mockUploadHistoryModel.create).not.toHaveBeenCalled();
      expect(mockDurQueue.add).not.toHaveBeenCalled();
    });
  });

  describe('retryUpload', () => {
    const ulbUser: AuthUser = {
      _id: '507f1f77bcf86cd799439093',
      role: 'ULB',
      scope: Scope.ULB,
      ulb: ulbId,
    } as AuthUser;

    const durWithUpload = {
      _id: durId,
      ulb: ulbId,
      design_year: designYearId,
      financialYear: '2026-27',
      currentFormStatus: FORM_STATUS.IN_PROGRESS,
      documents: [
        {
          docId: 'tiedGrant',
          processingStatus: 'FAILED',
          currentUpload: { uploadId: 'upload-1', file: { path: 's3/key/tiedGrant.pdf' } },
          manualReviewDecision: null,
          uploadBlockedUntil: null,
        },
        { docId: 'untiedGrant', currentUpload: null },
      ],
    };

    beforeEach(() => {
      mockDurModel.findById.mockReturnValue(mockQuery(durWithUpload));
    });

    it('updates the current upload slot (compare-and-set) and its upload-history row', async () => {
      await service.retryUpload(durId, 'tiedGrant' as any, ulbUser);

      expect(mockDurModel.updateOne).toHaveBeenCalledWith(
        {
          _id: durId,
          documents: {
            $elemMatch: {
              docId: 'tiedGrant',
              'currentUpload.uploadId': 'upload-1',
              processingStatus: { $ne: 'PASSED' },
            },
          },
        },
        expect.objectContaining({ $set: expect.objectContaining({ 'documents.$.processingStatus': 'PROCESSING' }) }),
      );
      expect(mockUploadHistoryModel.updateOne).toHaveBeenCalledWith(
        { uploadId: 'upload-1' },
        expect.objectContaining({
          $set: expect.objectContaining({ processingStatus: 'PROCESSING' }),
          $inc: { retryValidationCount: 1 },
        }),
      );
    });

    it("clears the previous run's verdict and manual-review flag, so a crash on the retry can't reuse the old FAIL", async () => {
      await service.retryUpload(durId, 'tiedGrant' as any, ulbUser);

      expect(mockDurModel.updateOne).toHaveBeenCalledWith(
        {
          _id: durId,
          documents: {
            $elemMatch: {
              docId: 'tiedGrant',
              'currentUpload.uploadId': 'upload-1',
              processingStatus: { $ne: 'PASSED' },
            },
          },
        },
        expect.objectContaining({
          $set: expect.objectContaining({
            'documents.$.currentUpload.ocrInfo.validationStatus': null,
            'documents.$.currentUpload.ocrInfo.failedChecks': [],
            'documents.$.currentUpload.ocrInfo.isManualReviewRequested': false,
            'documents.$.currentUpload.ocrInfo.manualReviewRequestedAt': null,
          }),
        }),
      );
      expect(mockUploadHistoryModel.updateOne).toHaveBeenCalledWith(
        { uploadId: 'upload-1' },
        expect.objectContaining({
          $set: expect.objectContaining({ 'ocrInfo.validationStatus': null, 'ocrInfo.isManualReviewRequested': false }),
        }),
      );
    });

    it('returns 409 and leaves history and the queue alone when the slot changed meanwhile', async () => {
      mockDurModel.updateOne.mockResolvedValue({ modifiedCount: 0 });

      await expect(service.retryUpload(durId, 'tiedGrant' as any, ulbUser)).rejects.toBeInstanceOf(ConflictException);
      expect(mockUploadHistoryModel.updateOne).not.toHaveBeenCalled();
      expect(mockDurQueue.add).not.toHaveBeenCalled();
    });

    it('refuses to retry a document that already passed', async () => {
      mockDurModel.findById.mockReturnValue(
        mockQuery({
          ...durWithUpload,
          documents: [{ ...durWithUpload.documents[0], processingStatus: 'PASSED' }, durWithUpload.documents[1]],
        }),
      );

      await expect(service.retryUpload(durId, 'tiedGrant' as any, ulbUser)).rejects.toThrow(
        'This document has already passed validation and cannot be retried.',
      );
      expect(mockDurQueue.add).not.toHaveBeenCalled();
    });

    it('enqueues a fresh validation job for the same upload', async () => {
      await service.retryUpload(durId, 'tiedGrant' as any, ulbUser);

      expect(mockDurQueue.add).toHaveBeenCalledWith(
        'dur-tiedGrant-upload-1',
        expect.objectContaining({ uploadId: 'upload-1', s3Key: 's3/key/tiedGrant.pdf' }),
        expect.anything(),
      );
    });
  });

  describe('getFormConfig', () => {
    it('fetches formId 36 for the given year and returns its meta/data', async () => {
      mockFormJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
        meta: { note: 'DUR' },
        data: [{ key: 'tiedGrant', label: 'Tied Grant' }],
      });

      const result = await service.getFormConfig('year-1');

      expect(mockFormJsonService.findActiveByDesignYearAndFormId).toHaveBeenCalledWith('year-1', 36);
      expect(result).toEqual({ meta: { note: 'DUR' }, data: [{ key: 'tiedGrant', label: 'Tied Grant' }] });
    });

    it('defaults meta/data to empty when the formjson document omits them', async () => {
      mockFormJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({});

      const result = await service.getFormConfig('year-1');

      expect(result).toEqual({ meta: {}, data: [] });
    });
  });

  describe('decideDur', () => {
    it('rejects non-STATE/ADMIN users', async () => {
      mockDurModel.findById.mockReturnValue(mockQuery(baseDur));
      const ulbUser = { _id: 'u1', role: 'ULB', scope: Scope.ULB } as AuthUser;

      await expect(service.decideDur(durId, { decision: 'APPROVED' }, ulbUser)).rejects.toThrow(
        'Only STATE or ADMIN users may decide DUR forms',
      );
    });

    it('rejects when the STATE user is in a different state than the ULB', async () => {
      mockDurModel.findById.mockReturnValue(mockQuery(baseDur));
      mockUlbModel.findById.mockReturnValue(mockQuery({ state: 'other-state' }));

      await expect(service.decideDur(durId, { decision: 'APPROVED' }, stateUser)).rejects.toThrow(
        'You can only decide DUR forms of ULBs you review',
      );
    });

    describe('ADC ownership', () => {
      const adcId = '507f1f77bcf86cd799439aaa';
      const otherAdcId = '507f1f77bcf86cd799439bbb';
      const adcUser: AuthUser = { ...stateUser, adc: adcId, xviFcSubrole: 'reviewer' } as AuthUser;

      it('refuses the State user deciding a form of an ADC-owned ULB — the ADC decides, the State is view-only', async () => {
        mockDurModel.findById.mockReturnValue(mockQuery(baseDur));
        mockUlbModel.findById.mockReturnValue(mockQuery({ state: stateId, adc: adcId }));

        await expect(service.decideDur(durId, { decision: 'APPROVED' }, stateUser)).rejects.toThrow(
          'You can only decide DUR forms of ULBs you review',
        );
        expect(mockDurModel.findOneAndUpdate).not.toHaveBeenCalled();
      });

      it("lets the ADC user decide a form of their own ADC's ULB", async () => {
        mockDurModel.findById.mockReturnValue(mockQuery(baseDur));
        mockUlbModel.findById.mockReturnValue(mockQuery({ state: stateId, adc: adcId }));
        mockDurModel.findOneAndUpdate.mockReturnValue(
          mockQuery({
            _id: durId,
            currentFormStatus: FORM_STATUS.APPROVED_BY_STATE,
            currentFormStatusLabel: 'Approved By State',
          }),
        );

        const result = await service.decideDur(durId, { decision: 'APPROVED' }, adcUser);

        expect(result.data.currentFormStatus).toBe(FORM_STATUS.APPROVED_BY_STATE);
      });

      it("refuses the ADC user on another ADC's ULB and on a ULB with no ADC", async () => {
        mockDurModel.findById.mockReturnValue(mockQuery(baseDur));

        mockUlbModel.findById.mockReturnValue(mockQuery({ state: stateId, adc: otherAdcId }));
        await expect(service.decideDur(durId, { decision: 'APPROVED' }, adcUser)).rejects.toThrow(
          'You can only decide DUR forms of ULBs you review',
        );

        mockUlbModel.findById.mockReturnValue(mockQuery({ state: stateId, adc: null }));
        await expect(service.decideDur(durId, { decision: 'APPROVED' }, adcUser)).rejects.toThrow(
          'You can only decide DUR forms of ULBs you review',
        );
        expect(mockDurModel.findOneAndUpdate).not.toHaveBeenCalled();
      });

      it("refuses the ADC user reading another ADC's ULB, but lets the State read an ADC-owned one", async () => {
        mockUlbModel.findById.mockReturnValue(mockQuery({ state: stateId, adc: otherAdcId }));
        await expect(service.validateViewAccess({ ulb: ulbId as any }, adcUser)).rejects.toThrow('Access denied');

        mockUlbModel.findById.mockReturnValue(mockQuery({ state: stateId, adc: adcId }));
        await expect(service.validateViewAccess({ ulb: ulbId as any }, stateUser)).resolves.toEqual({
          state: stateId,
          adc: adcId,
        });
      });
    });

    it('rejects deciding a form that is not UNDER_REVIEW_BY_STATE', async () => {
      mockDurModel.findById.mockReturnValue(mockQuery({ ...baseDur, currentFormStatus: FORM_STATUS.NOT_STARTED }));

      await expect(service.decideDur(durId, { decision: 'APPROVED' }, stateUser)).rejects.toThrow(
        'This form cannot be decided while its status is',
      );
    });

    it('answers a stale page with 409 (not 403, which logs out) and never names PMU or the SO', async () => {
      mockDurModel.findById.mockReturnValue(
        mockQuery({ ...baseDur, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO }),
      );

      const attempt = service.decideDur(durId, { decision: 'APPROVED' }, stateUser);
      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toThrow('while its status is Under Review by MoHUA.');
    });

    it('approves the form, writes stateDecision + log, and sends no return notification', async () => {
      mockDurModel.findById.mockReturnValue(mockQuery(baseDur));
      mockDurModel.findOneAndUpdate.mockReturnValue(
        mockQuery({
          _id: durId,
          currentFormStatus: FORM_STATUS.APPROVED_BY_STATE,
          currentFormStatusLabel: 'Approved By State',
        }),
      );

      const result = await service.decideDur(durId, { decision: 'APPROVED' }, stateUser);

      expect(mockDurModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: durId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE },
        expect.objectContaining({
          $set: expect.objectContaining({ currentFormStatus: FORM_STATUS.APPROVED_BY_STATE }),
        }),
        { new: true },
      );
      expect(mockFormLogModel.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'APPROVED', toStatus: FORM_STATUS.APPROVED_BY_STATE }),
      );
      expect(mockFormReturnedNotification.notifyReturned).not.toHaveBeenCalled();
      expect(result.data.currentFormStatus).toBe(FORM_STATUS.APPROVED_BY_STATE);
    });

    it('returns the form and fires the return notification', async () => {
      mockDurModel.findById.mockReturnValue(mockQuery(baseDur));
      mockDurModel.findOneAndUpdate.mockReturnValue(
        mockQuery({
          _id: durId,
          currentFormStatus: FORM_STATUS.RETURNED_BY_STATE,
          currentFormStatusLabel: 'Returned By State',
        }),
      );

      await service.decideDur(durId, { decision: 'RETURNED', note: 'Please fix the tied grant document.' }, stateUser);

      expect(mockFormReturnedNotification.notifyReturned).toHaveBeenCalledWith(
        expect.objectContaining({
          formName: 'Detailed Utilisation Report',
          note: 'Please fix the tied grant document.',
        }),
      );
    });
  });

  describe('undoDurApproval', () => {
    it('answers 409, in MoHUA wording, when PMU acted after the page loaded (a 403 would log the user out)', async () => {
      mockDurModel.findById.mockReturnValue(
        mockQuery({ ...baseDur, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO }),
      );

      const result = service.undoDurApproval(durId, stateUser);
      await expect(result).rejects.toBeInstanceOf(ConflictException);
      await expect(result).rejects.toThrow(/while its status is Under Review by MoHUA/);
    });

    it('rejects undo when the form is not APPROVED_BY_STATE', async () => {
      mockDurModel.findById.mockReturnValue(
        mockQuery({ ...baseDur, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE }),
      );

      await expect(service.undoDurApproval(durId, stateUser)).rejects.toThrow(
        "This form's approval cannot be undone while its status is",
      );
    });

    it('undoes through the workflow engine, pinned on Approved by State', async () => {
      mockDurModel.findById.mockReturnValue(
        mockQuery({ ...baseDur, currentFormStatus: FORM_STATUS.APPROVED_BY_STATE }),
      );

      const result = await service.undoDurApproval(durId, stateUser);

      expect(mockWorkflow.run).toHaveBeenCalledWith(
        mockWorkflowAdapter,
        durId,
        'stateUndo',
        { expectedStatus: FORM_STATUS.APPROVED_BY_STATE },
        expect.objectContaining({ user: stateUser }),
      );
      expect(result.data).toMatchObject({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE });
    });

    it('passes on the engine refusal, e.g. the ULB is in a claim letter', async () => {
      mockDurModel.findById.mockReturnValue(
        mockQuery({ ...baseDur, currentFormStatus: FORM_STATUS.APPROVED_BY_STATE }),
      );
      mockWorkflow.run.mockRejectedValue(new ConflictException('This ULB is in a claim letter'));

      await expect(service.undoDurApproval(durId, stateUser)).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('bulkDecideDur', () => {
    it('decides each id independently and tallies success/failure', async () => {
      mockDurModel.findById.mockReturnValueOnce(mockQuery(baseDur)).mockReturnValueOnce(mockQuery(null));
      mockDurModel.findOneAndUpdate.mockReturnValue(
        mockQuery({
          _id: durId,
          currentFormStatus: FORM_STATUS.APPROVED_BY_STATE,
          currentFormStatusLabel: 'Approved By State',
        }),
      );

      const idA = '507f1f77bcf86cd799439021';
      const idB = '507f1f77bcf86cd799439022';
      const result = await service.bulkDecideDur({ decision: 'APPROVED', ids: [idA, idB] }, adminUser);

      expect(result.data.total).toBe(2);
      expect(result.data.succeeded).toBe(1);
      expect(result.data.failed).toBe(1);
      expect(result.data.results[1]).toMatchObject({ id: idB, success: false });
    });
  });

  describe('findByUlbAndYear', () => {
    const stub = {
      _id: durId,
      ulb: ulbId,
      currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
      currentFormStatusLabel: 'Exempted',
      isExemptionStub: true,
      declaredAt: null,
      stateDecision: null,
      mohuaDecision: null,
      documents: [],
    };

    it('rejects an out-of-scope STATE caller before any write, not after materialization', async () => {
      const otherStateUser: AuthUser = { ...stateUser, state: 'a-different-state-id' } as AuthUser;
      mockUlbModel.findById.mockReturnValue(mockQuery({ state: stateId })); // ULB's real state, not otherStateUser's
      mockYearAccessService.isFormExempt.mockResolvedValue(true);
      mockDurModel.findOne.mockReturnValue(mockQuery(null));

      await expect(service.findByUlbAndYear(ulbId, designYearId, otherStateUser)).rejects.toThrow(ForbiddenException);

      expect(mockDurModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('returns null without checking exemption when a real record already exists (golden rule)', async () => {
      mockDurModel.findOne.mockReturnValue(mockQuery({ ...baseDur, documents: [] }));
      mockDurModel.findById.mockReturnValue(mockQuery({ ...baseDur, documents: [] }));

      await service.findByUlbAndYear(ulbId, designYearId, stateUser);

      expect(mockYearAccessService.isFormExempt).not.toHaveBeenCalled();
      expect(mockDurModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it("reports the State's pending exemption even before the ULB has a DUR form", async () => {
      mockDurModel.findOne.mockReturnValue(mockQuery(null));
      mockExemptionResolverService.resolveDiscretionaryDisplay.mockResolvedValue({
        exemptionStatus: 'PENDING',
        exemptionMohuaRemarks: null,
      });

      const result = await service.findByUlbAndYear(ulbId, designYearId, stateUser);

      expect(result).toEqual(
        expect.objectContaining({
          id: null,
          currentFormStatus: FORM_STATUS.NOT_STARTED,
          documents: [],
          exemptionStatus: 'PENDING',
        }),
      );
    });

    it('adds the exemption fields to an existing form', async () => {
      mockDurModel.findOne.mockReturnValue(mockQuery({ ...baseDur, documents: [] }));
      mockDurModel.findById.mockReturnValue(mockQuery({ ...baseDur, documents: [] }));
      mockExemptionResolverService.resolveDiscretionaryDisplay.mockResolvedValue({
        exemptionStatus: 'REJECTED',
        exemptionMohuaRemarks: 'Submit it',
      });

      const result = await service.findByUlbAndYear(ulbId, designYearId, stateUser);

      expect(result).toEqual(
        expect.objectContaining({ exemptionStatus: 'REJECTED', exemptionMohuaRemarks: 'Submit it' }),
      );
    });

    it('does not materialize a stub when the ULB is not exempted (default)', async () => {
      mockDurModel.findOne.mockReturnValue(mockQuery(null));

      const result = await service.findByUlbAndYear(ulbId, designYearId, stateUser);

      expect(mockDurModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it('materializes an exemption stub and returns it when the ULB is exempted', async () => {
      mockYearAccessService.isFormExempt.mockResolvedValue(true);
      mockDurModel.findOne
        .mockReturnValueOnce(mockQuery(null)) // findByUlbAndYear's own first read: no record yet
        .mockReturnValueOnce(mockQuery(stub)); // materializeExemptionStubIfNeeded's re-read after upsert
      mockDurModel.findById.mockReturnValue(mockQuery(stub)); // getProcessingStatus's own lookup

      const result = await service.findByUlbAndYear(ulbId, designYearId, stateUser);

      expect(mockYearAccessService.isFormExempt).toHaveBeenCalledWith(
        expect.objectContaining({ state: stateId }),
        expect.objectContaining({ year: '2026-27' }),
        DUR_FORM_ID,
      );
      expect(mockDurModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ ulb: expect.anything(), design_year: expect.anything() }),
        expect.objectContaining({
          $setOnInsert: expect.objectContaining({
            currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
            isExemptionStub: true,
          }),
        }),
        { upsert: true },
      );
      expect(result?.currentFormStatus).toBe(FORM_STATUS.EXEMPTED_ACKNOWLEDGED);
    });

    describe('undoing an exemption (existing stub, no longer exempt)', () => {
      it('is a no-op when still exempt - the stub is returned unchanged', async () => {
        mockYearAccessService.isFormExempt.mockResolvedValue(true);
        mockDurModel.findOne.mockReturnValue(mockQuery(stub));
        mockDurModel.findById.mockReturnValue(mockQuery(stub));

        const result = await service.findByUlbAndYear(ulbId, designYearId, stateUser);

        expect(mockDurModel.deleteOne).not.toHaveBeenCalled();
        expect(result?.currentFormStatus).toBe(FORM_STATUS.EXEMPTED_ACKNOWLEDGED);
      });

      it('deletes the stub (filtered on isExemptionStub:true) when the admin has undone the exemption', async () => {
        mockYearAccessService.isFormExempt.mockResolvedValue(false);
        mockDurModel.findOne.mockReturnValue(mockQuery(stub));

        const result = await service.findByUlbAndYear(ulbId, designYearId, stateUser);

        expect(mockDurModel.deleteOne).toHaveBeenCalledWith({ _id: durId, isExemptionStub: true });
        expect(result).toBeNull();
      });

      it('does not revalidate a real (non-stub) record', async () => {
        mockDurModel.findOne.mockReturnValue(mockQuery({ ...baseDur, documents: [] }));
        mockDurModel.findById.mockReturnValue(mockQuery({ ...baseDur, documents: [] }));

        await service.findByUlbAndYear(ulbId, designYearId, stateUser);

        expect(mockYearAccessService.isFormExempt).not.toHaveBeenCalled();
        expect(mockDurModel.deleteOne).not.toHaveBeenCalled();
      });
    });
  });

  describe('listUlbSubmissions', () => {
    it('rejects non-STATE/ADMIN users', async () => {
      const ulbUser = { _id: 'u1', role: 'ULB', scope: Scope.ULB } as AuthUser;
      await expect(
        service.listUlbSubmissions({ designYearId: 'year-1', page: 1, pageSize: 20 }, ulbUser),
      ).rejects.toThrow('Only STATE or ADMIN users may list ULB submissions');
    });

    it('returns rows/total/counts from the aggregation', async () => {
      const row = {
        ulbId: 'ulb-1',
        ulbCode: 'C1',
        censusCode: 'CN1',
        ulbName: 'Test ULB',
        formStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE,
        lastUpdatedAt: null,
        enteredReviewAt: null,
        durId: durId,
      };
      mockUlbModel.aggregate.mockReturnValue({
        exec: () => Promise.resolve([{ data: [row], totalCount: [{ count: 1 }], counts: [] }]),
      });

      const result = await service.listUlbSubmissions({ designYearId, page: 1, pageSize: 20 }, stateUser);

      expect(result.data.total).toBe(1);
      expect(result.data.rows).toEqual([{ ...row, adcName: null, canReview: true }]);
    });

    it("overlays the State's exemption requests, filters with them, and counts them apart", async () => {
      const pendingUlb = '507f1f77bcf86cd799439aa1';
      mockExemptionResolverService.resolveDiscretionaryForYear.mockResolvedValue(
        new Map([[pendingUlb, { currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, mohuaRemarks: null }]]),
      );
      mockUlbModel.aggregate.mockReturnValue({
        exec: () =>
          Promise.resolve([
            {
              data: [],
              totalCount: [],
              counts: [
                { _id: FORM_STATUS.NOT_STARTED, count: 3 },
                { _id: 'PENDING', count: 1 },
              ],
            },
          ]),
      });

      const result = await service.listUlbSubmissions(
        {
          designYearId,
          page: 1,
          pageSize: 20,
          status: [FORM_STATUS.EXEMPTED_ACKNOWLEDGED],
          exemptionStatus: ['PENDING'],
        },
        stateUser,
      );

      type Stage = {
        $addFields?: { exemptionStatus?: { $switch: { branches: { case: { $in: [unknown, unknown[]] } }[] } } };
        $facet?: { data: unknown[] };
      };
      const [pipeline] = mockUlbModel.aggregate.mock.calls[0] as [Stage[]];
      const overlay = pipeline.find((stage) => stage.$addFields?.exemptionStatus)?.$addFields?.exemptionStatus;
      expect(overlay?.$switch.branches[0].case.$in[1].map(String)).toEqual([pendingUlb]);
      expect(pipeline.at(-1)?.$facet?.data[0]).toEqual({
        $match: {
          $or: [
            { exemptionStatus: null, formStatus: { $in: [FORM_STATUS.EXEMPTED_ACKNOWLEDGED] } },
            { exemptionStatus: { $in: ['PENDING'] } },
          ],
        },
      });
      expect(result.data.counts[FORM_STATUS.NOT_STARTED]).toBe(3);
      expect(result.data.exemptionCounts).toEqual({ PENDING: 1, APPROVED: 0, REJECTED: 0 });
    });

    it('includes an EXEMPTED_ACKNOWLEDGED fallback for a documentless-but-exempt ULB in the aggregation pipeline', async () => {
      const exemptUlbId = 'ulb-exempt-1';
      mockUlbModel.find.mockReturnValue(mockQuery([{ _id: exemptUlbId, startYear: 2026, yearAccess: {} }]));
      mockExemptionResolverService.resolveBulk.mockResolvedValue(
        new Map([[exemptUlbId, { exempted: true, source: 'AUTOMATIC' }]]),
      );

      await service.listUlbSubmissions({ designYearId, page: 1, pageSize: 20 }, stateUser);

      const pipeline = mockUlbModel.aggregate.mock.calls[0][0];
      const addFieldsStage = pipeline.find(
        (stage: Record<string, unknown>) =>
          typeof stage.$addFields === 'object' && stage.$addFields !== null && 'formStatus' in stage.$addFields,
      );
      const exemptIds = addFieldsStage.$addFields.formStatus.$cond[2].$cond[0].$in[1];
      expect(exemptIds).toEqual([exemptUlbId]);
      expect(mockExemptionResolverService.resolveBulk).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ year: '2026-27' }),
        DUR_FORM_ID,
      );
    });

    it("does not trust a stale exemption stub's stored status - falls through to the live exemption check", async () => {
      await service.listUlbSubmissions({ designYearId, page: 1, pageSize: 20 }, stateUser);

      const pipeline = mockUlbModel.aggregate.mock.calls[0][0];
      const addFieldsStage = pipeline.find(
        (stage: Record<string, unknown>) =>
          typeof stage.$addFields === 'object' && stage.$addFields !== null && 'formStatus' in stage.$addFields,
      );
      const [condition, trueBranch] = addFieldsStage.$addFields.formStatus.$cond;
      expect(condition).toEqual({
        $and: [{ $ne: [{ $ifNull: ['$dur', null] }, null] }, { $ne: ['$dur.isExemptionStub', true] }],
      });
      expect(trueBranch).toBe('$dur.currentFormStatus');
    });

    it('excludes XVIFC-ineligible ULB types (e.g. Cantonment Boards) from the $match stage', async () => {
      const cantonmentTypeId = 'type-cantonment';
      mockUlbEligibilityService.getIneligibleUlbTypeIds.mockResolvedValue([cantonmentTypeId]);

      await service.listUlbSubmissions({ designYearId, page: 1, pageSize: 20 }, stateUser);

      const pipeline = mockUlbModel.aggregate.mock.calls[0][0];
      expect(pipeline[0].$match.ulbType).toEqual({ $nin: [cantonmentTypeId] });
    });

    it('skips the exemption lookup entirely when the design year is not found', async () => {
      mockYearModel.findById.mockReturnValue(mockQuery(null));

      await service.listUlbSubmissions({ designYearId, page: 1, pageSize: 20 }, stateUser);

      expect(mockUlbModel.find).not.toHaveBeenCalled();
      expect(mockExemptionResolverService.resolveBulk).not.toHaveBeenCalled();
    });
  });

  describe('submitToState', () => {
    const ulbUser = { _id: '507f1f77bcf86cd799439093', role: 'ULB', scope: Scope.ULB, ulb: ulbId } as AuthUser;
    const doc = (docId: string) => ({ docId, processingStatus: 'PASSED', currentUpload: { uploadId: `up-${docId}` } });

    it('pins the write on the files it checked, and 409s when one changed meanwhile', async () => {
      mockDurModel.findById.mockReturnValue(
        mockQuery({
          ...baseDur,
          currentFormStatus: FORM_STATUS.IN_PROGRESS,
          documents: [doc('tiedGrant'), doc('untiedGrant')],
        }),
      );
      mockDurModel.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });

      await expect(service.submitToState(durId, {} as never, ulbUser)).rejects.toBeInstanceOf(ConflictException);
      expect(mockDurModel.updateOne.mock.calls[0][0].$and).toEqual([
        {
          documents: {
            $elemMatch: { docId: 'tiedGrant', 'currentUpload.uploadId': 'up-tiedGrant', processingStatus: 'PASSED' },
          },
        },
        {
          documents: {
            $elemMatch: {
              docId: 'untiedGrant',
              'currentUpload.uploadId': 'up-untiedGrant',
              processingStatus: 'PASSED',
            },
          },
        },
      ]);
      expect(mockFormLogModel.create).not.toHaveBeenCalled();
    });
  });

  describe('getProcessingStatus', () => {
    it("never sends the reviewers' or uploader's IP address and browser", async () => {
      const decidedBy = { userId: 'u', role: 'STATE', name: 'S', ipAddress: '10.0.0.1', userAgent: 'Firefox' };
      mockDurModel.findById.mockReturnValue(
        mockQuery({
          ...baseDur,
          stateDecision: { status: 'APPROVED', note: null, decidedAt: new Date(), decidedBy },
          mohuaDecision: { status: 'APPROVED', note: null, decidedAt: new Date(), decidedBy },
          documents: [
            {
              docId: 'tiedGrant',
              processingStatus: 'PASSED',
              stateDecision: { status: 'APPROVED', note: null, decidedAt: new Date(), decidedBy },
              currentUpload: {
                uploadId: 'up-1',
                file: { path: 'k' },
                userInfo: { userId: 'u', ipAddress: '10.0.0.2', userAgent: 'Edge' },
              },
            },
          ],
        }),
      );

      const result = await service.getProcessingStatus(durId, adminUser);

      expect(JSON.stringify(result)).not.toMatch(/ipAddress|userAgent/);
      expect(result.stateDecision?.decidedBy).toMatchObject({ name: 'S', role: 'STATE' });
    });
  });

  describe('getDurFormLogs', () => {
    it('rejects an invalid id', async () => {
      await expect(service.getDurFormLogs('not-an-id', stateUser)).rejects.toThrow('Invalid DUR id.');
    });

    it('returns the mapped log history for a valid id', async () => {
      mockDurModel.findById.mockReturnValue(mockQuery({ ulb: ulbId }));
      mockFormLogModel.find.mockReturnValue(
        mockQuery([
          {
            action: 'SUBMITTED',
            toStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE,
            toStatusLabel: 'Under Review By State',
            actorStage: 'ULB',
            userInfo: { role: 'ULB' },
            note: undefined,
            batchId: undefined,
            createdAt: new Date('2026-01-01'),
          },
        ]),
      );

      const result = await service.getDurFormLogs('507f1f77bcf86cd799439011', stateUser);

      expect(result.data).toEqual([
        expect.objectContaining({ action: 'SUBMITTED', actorRole: 'ULB', note: null, batchId: null }),
      ]);
    });
  });
});
