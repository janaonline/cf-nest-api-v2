import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { ClaimGuardBusyException } from '../services/pmu-undo-eligibility.service';
import type { UlbClaimLocks } from '../services/ulb-claim-lock.service';
import { BULK_CHUNK_SIZE, ULB_FORM_CHANGED_MESSAGE } from './ulb-form-workflow.constants';
import { UlbFormWorkflowService } from './ulb-form-workflow.service';
import type { UlbFormLogEntry, UlbFormRecord, UlbFormWorkflowAdapter } from './ulb-form-workflow.types';

const oid = () => new Types.ObjectId();
const chain = <T>(value: T) => {
  const c: Record<string, jest.Mock> = {};
  for (const m of ['session', 'lean', 'sort', 'select']) c[m] = jest.fn(() => c);
  c['exec'] = jest.fn().mockResolvedValue(value);
  return c;
};

const NO_LOCKS: UlbClaimLocks = { locked: false, submitted: null, draft: null };
const DRAFT_LOCK: UlbClaimLocks = {
  locked: true,
  submitted: null,
  draft: { installment: 1, batchNumber: 2, status: 2 },
};
const SUBMITTED_LOCK: UlbClaimLocks = {
  locked: true,
  submitted: { installment: 1, batchNumber: 1, status: FORM_STATUS.UNDER_REVIEW_BY_SO },
  draft: null,
};

describe('UlbFormWorkflowService', () => {
  const user = { _id: oid().toString(), role: 'MOHUA_PMU', scope: 'PMU' } as unknown as AuthUser;
  const actor = { user, name: 'P. Reviewer', ipAddress: '1.1.1.1', userAgent: 'jest' };
  const stateDecision = {
    status: 'APPROVED' as const,
    note: null,
    decidedBy: { userId: oid(), role: 'STATE', name: 'S', ipAddress: null, userAgent: null },
    decidedAt: new Date('2026-12-01T00:00:00Z'),
  };

  let raw: Record<string, unknown>;
  let model: Record<string, jest.Mock>;
  let adapter: UlbFormWorkflowAdapter & { writeLogs: jest.Mock; historyLogs: jest.Mock; pickableDocIds: jest.Mock };
  let undoGuard: { touchClaimUndoGuard: jest.Mock };
  let claimLocks: { find: jest.Mock; lockYears: jest.Mock };
  let redis: Record<string, jest.Mock>;
  let session: Record<string, jest.Mock>;
  let years: { _id: Types.ObjectId; year: string }[];
  let service: UlbFormWorkflowService;

  const logged = (): UlbFormLogEntry[] =>
    adapter.writeLogs.mock.calls.flatMap(([items]: [{ entries: UlbFormLogEntry[] }[]]) =>
      items.flatMap((i) => i.entries),
    );

  beforeEach(() => {
    raw = {
      _id: oid(),
      ulb: oid(),
      state: oid(),
      design_year: oid(),
      form_status_id: FORM_STATUS.APPROVED_BY_STATE,
      updatedAt: new Date('2026-12-02T00:00:00Z'),
      documents: [
        {
          docId: 'balance-sheet',
          stateDecision,
          currentUpload: { uploadId: 'up-bs', uploadedAt: new Date('2026-11-30T00:00:00Z') },
        },
        {
          docId: 'auditors-report',
          stateDecision,
          currentUpload: { uploadId: 'up-ar', uploadedAt: new Date('2026-11-30T00:00:00Z') },
        },
      ],
    };
    model = {
      findOne: jest.fn(() => chain(raw)),
      find: jest.fn(() => chain([raw])),
      updateOne: jest.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
      updateMany: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    };
    adapter = {
      formId: 30,
      label: 'Audited Annual Accounts',
      model: model as never,
      statusField: 'form_status_id',
      yearField: 'design_year',
      baseFilter: { sectionType: 'audited' },
      extraProjection: {},
      statusSet: (s: number) => ({ form_status_id: s }),
      auditSet: (id: Types.ObjectId) => ({ modifiedBy: id }),
      stateUndoSet: () => ({ stateDecision: null }),
      yearFilter: (y: Types.ObjectId) => ({ design_year: y }),
      lockYearOf: (r: UlbFormRecord) => r.yearId,
      pickableDocIds: jest.fn().mockResolvedValue(['balance-sheet', 'auditors-report']),
      historyLogs: jest.fn().mockResolvedValue([]),
      writeLogs: jest.fn().mockResolvedValue(undefined),
    };
    undoGuard = { touchClaimUndoGuard: jest.fn().mockResolvedValue(undefined) };
    claimLocks = { find: jest.fn().mockResolvedValue(NO_LOCKS), lockYears: jest.fn().mockResolvedValue([]) };
    redis = {
      incr: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(1),
      del: jest.fn().mockResolvedValue(1),
    };
    session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn().mockResolvedValue(undefined),
      inTransaction: jest.fn().mockReturnValue(true),
    };
    years = [];
    service = new UlbFormWorkflowService(
      { startSession: jest.fn().mockResolvedValue(session) } as never,
      undoGuard as never,
      claimLocks as never,
      redis as never,
      { get: () => 'test' } as never,
      { find: jest.fn(() => chain(years)) } as never,
    );
  });

  const id = () => raw['_id'] as Types.ObjectId;

  describe('pmuApprove', () => {
    it('writes 8 -> 15 pinned on 8, with an APPROVED PMU decision and one log row', async () => {
      const result = await service.run(adapter, id(), 'pmuApprove', { expectedStatus: 8 }, actor);

      expect(result).toMatchObject({ fromStatus: 8, toStatus: 15 });
      const [filter, update] = model.updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: id(), form_status_id: 8 });
      expect(update.$set).toMatchObject({
        form_status_id: 15,
        pmuDecision: expect.objectContaining({ status: 'APPROVED' }),
      });
      expect(logged()).toEqual([expect.objectContaining({ action: 'APPROVED', toStatus: 15, actorStage: 'PMU' })]);
      expect(undoGuard.touchClaimUndoGuard).not.toHaveBeenCalled();
      expect(redis.del).toHaveBeenCalled();
    });

    it('409s when the page showed another status, and writes nothing', async () => {
      await expect(service.run(adapter, id(), 'pmuApprove', { expectedStatus: 3 }, actor)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(model.updateOne).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
    });

    it('409s when the State approved again since the page loaded (same status, newer approval)', async () => {
      raw['stateDecision'] = stateDecision;
      await expect(
        service.run(
          adapter,
          id(),
          'pmuApprove',
          { expectedStatus: 8, expectedStateDecidedAt: '2026-11-20T00:00:00.000Z' },
          actor,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(model.updateOne).not.toHaveBeenCalled();
    });

    it('approves when the State approval time matches what the page showed', async () => {
      raw['stateDecision'] = stateDecision;
      await service.run(
        adapter,
        id(),
        'pmuApprove',
        { expectedStatus: 8, expectedStateDecidedAt: stateDecision.decidedAt.toISOString() },
        actor,
      );
      expect(model.updateOne).toHaveBeenCalled();
    });

    it('409s when the form is not at 8', async () => {
      raw['form_status_id'] = FORM_STATUS.UNDER_REVIEW_BY_SO;
      await expect(service.run(adapter, id(), 'pmuApprove', {}, actor)).rejects.toThrow(/Under Review by MoHUA/);
    });

    it('409s when the pinned write matched nothing (someone moved it first), and logs nothing', async () => {
      model.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
      await expect(service.run(adapter, id(), 'pmuApprove', {}, actor)).rejects.toBeInstanceOf(ConflictException);
      expect(adapter.writeLogs).not.toHaveBeenCalled();
    });

    it('turns a Mongo write conflict into a 409', async () => {
      model.updateOne.mockRejectedValue(Object.assign(new Error('WriteConflict'), { code: 112 }));
      await expect(service.run(adapter, id(), 'pmuApprove', {}, actor)).rejects.toBeInstanceOf(ConflictException);
    });

    it('is allowed while the ULB is in a draft letter (D12)', async () => {
      claimLocks.find.mockResolvedValue(DRAFT_LOCK);
      await expect(service.run(adapter, id(), 'pmuApprove', {}, actor)).resolves.toMatchObject({ toStatus: 15 });
    });
  });

  describe('pmuReturn', () => {
    it('needs a remark', async () => {
      await expect(
        service.run(adapter, id(), 'pmuReturn', { docIds: ['balance-sheet'] }, actor),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('needs at least one pickable document on a form with picks, and only pickable ones', async () => {
      await expect(service.run(adapter, id(), 'pmuReturn', { note: 'Fix the sheet' }, actor)).rejects.toThrow(
        /at least one document/,
      );
      await expect(
        service.run(adapter, id(), 'pmuReturn', { note: 'Fix the sheet', docIds: ['notes-to-accounts'] }, actor),
      ).rejects.toThrow(/can't be returned: notes-to-accounts/);
    });

    it('re-opens only the picked documents, keeps their old decisions for undo, and logs the breakdown', async () => {
      await service.run(adapter, id(), 'pmuReturn', { note: 'Fix the sheet', docIds: ['balance-sheet'] }, actor);

      const [filter, update, options] = model.updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: id(), form_status_id: 8 });
      expect(update.$set.form_status_id).toBe(14);
      expect(update.$set['documents.$[picked].stateDecision']).toMatchObject({
        status: 'RETURNED',
        note: 'Fix the sheet',
      });
      expect(update.$set.pmuDecision).toMatchObject({
        status: 'RETURNED',
        docIds: ['balance-sheet'],
        previousDocDecisions: [{ docId: 'balance-sheet', decision: stateDecision }],
        uploadsAtReturn: [
          { docId: 'balance-sheet', uploadId: 'up-bs' },
          { docId: 'auditors-report', uploadId: 'up-ar' },
        ],
        stage: 'PMU',
      });
      expect(update.$set['documents.$[picked].stateDecision']).toMatchObject({ stage: 'PMU' });
      expect(options.arrayFilters).toEqual([{ 'picked.docId': { $in: ['balance-sheet'] } }]);
      expect(logged()[0].documents).toEqual([
        { docId: 'balance-sheet', decision: 'RETURNED', comment: 'Fix the sheet' },
        { docId: 'auditors-report', decision: 'APPROVED' },
      ]);
    });

    it('refuses picks on a form without documents', async () => {
      adapter.pickableDocIds.mockResolvedValue(null);
      await expect(
        service.run(adapter, id(), 'pmuReturn', { note: 'Wrong IFSC code', docIds: ['x'] }, actor),
      ).rejects.toThrow(/no documents to pick/);
    });

    it('is refused while the ULB is in a submitted letter (D14), touching the claim guard first', async () => {
      claimLocks.find.mockResolvedValue(SUBMITTED_LOCK);
      await expect(
        service.run(adapter, id(), 'pmuReturn', { note: 'Fix the sheet', docIds: ['balance-sheet'] }, actor),
      ).rejects.toThrow(/submitted claim letter .*Under Review by MoHUA/);
      expect(undoGuard.touchClaimUndoGuard).toHaveBeenCalled();
      expect(model.updateOne).not.toHaveBeenCalled();
    });

    it('is allowed while the ULB is only in a draft', async () => {
      claimLocks.find.mockResolvedValue(DRAFT_LOCK);
      await expect(
        service.run(adapter, id(), 'pmuReturn', { note: 'Fix the sheet', docIds: ['balance-sheet'] }, actor),
      ).resolves.toMatchObject({ toStatus: 14 });
    });
  });

  describe('pmuUndo', () => {
    const returned = (extra: Record<string, unknown> = {}) => {
      raw['form_status_id'] = FORM_STATUS.RETURNED_BY_PMU;
      raw['pmuDecision'] = {
        status: 'RETURNED',
        note: 'Fix the sheet',
        decidedAt: new Date('2026-12-02T00:00:00Z'),
        docIds: ['balance-sheet'],
        previousDocDecisions: [{ docId: 'balance-sheet', decision: stateDecision }],
        uploadsAtReturn: [
          { docId: 'balance-sheet', uploadId: 'up-bs' },
          { docId: 'auditors-report', uploadId: 'up-ar' },
        ],
        ...extra,
      };
      adapter.historyLogs.mockResolvedValue([{ actorStage: 'PMU', toStatus: FORM_STATUS.RETURNED_BY_PMU }]);
    };

    it("refuses when the form's latest decision isn't PMU's", async () => {
      raw['form_status_id'] = FORM_STATUS.UNDER_REVIEW_BY_SO;
      adapter.historyLogs.mockResolvedValue([{ actorStage: 'MOHUA', toStatus: FORM_STATUS.UNDER_REVIEW_BY_SO }]);
      await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).rejects.toThrow(/not decided by PMU/);
    });

    it('refuses while the ULB is in any letter, draft included', async () => {
      returned();
      claimLocks.find.mockResolvedValue(DRAFT_LOCK);
      await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).rejects.toThrow(/hasn't submitted yet/);
    });

    it('refuses once the ULB re-uploaded after the return', async () => {
      returned();
      (raw['documents'] as { currentUpload: unknown }[])[0].currentUpload = {
        uploadId: 'up-bs-2',
        uploadedAt: new Date('2026-12-03T00:00:00Z'),
      };
      await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).rejects.toThrow(/started correcting/);
    });

    it('still catches a re-upload on a return made before the snapshot', async () => {
      returned({ uploadsAtReturn: undefined });
      (raw['documents'] as { currentUpload: { uploadedAt: Date } }[])[0].currentUpload.uploadedAt = new Date(
        '2026-12-03T00:00:00Z',
      );
      await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).rejects.toThrow(/started correcting/);
    });

    it.each([
      ['removed', null],
      ['replaced', { uploadId: 'up-bs-2', uploadedAt: new Date('2026-11-30T00:00:00Z') }],
    ])(
      'refuses once a re-opened document was %s, so "approved" never lands on another file',
      async (_label, upload) => {
        returned();
        (raw['documents'] as { currentUpload: unknown }[])[0].currentUpload = upload;
        await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).rejects.toThrow(/started correcting/);
        expect(model.updateOne).not.toHaveBeenCalled();
      },
    );

    it('refuses once a document that was not re-opened was removed (M2: nobody would review the change)', async () => {
      returned();
      (raw['documents'] as { currentUpload: unknown }[])[1].currentUpload = null;
      await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).rejects.toThrow(/started correcting/);
    });

    it('falls back to "uploaded since the return" for a return made before the snapshot', async () => {
      returned({ uploadsAtReturn: undefined });
      await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).resolves.toMatchObject({ toStatus: 8 });
    });

    it("refuses on the adapter's own reason (e.g. an exemption request)", async () => {
      returned();
      adapter.pmuUndoBlockReason = jest.fn().mockResolvedValue('An exemption request is under review.');
      await expect(service.run(adapter, id(), 'pmuUndo', {}, actor)).rejects.toThrow(/exemption request/);
    });

    it('puts back the picked documents, pins status and updatedAt, and logs 14 -> 10 -> 8 with the old remark', async () => {
      returned();

      await service.run(adapter, id(), 'pmuUndo', { expectedStatus: 14 }, actor);

      const [filter, update, options] = model.updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: id(), form_status_id: 14, updatedAt: raw['updatedAt'] });
      expect(update.$set).toMatchObject({
        form_status_id: 8,
        pmuDecision: null,
        'documents.$[d0].stateDecision': stateDecision,
      });
      expect(options.arrayFilters).toEqual([{ 'd0.docId': 'balance-sheet' }]);
      expect(logged().map((e) => [e.action, e.toStatus, e.note])).toEqual([
        ['UNDO', FORM_STATUS.UNDO, 'Fix the sheet'],
        ['UNDO', FORM_STATUS.APPROVED_BY_STATE, undefined],
      ]);
    });

    it('undoes an approval (15 -> 8) without touching documents', async () => {
      raw['form_status_id'] = FORM_STATUS.UNDER_REVIEW_BY_SO;
      adapter.historyLogs.mockResolvedValue([{ actorStage: 'PMU', toStatus: FORM_STATUS.UNDER_REVIEW_BY_SO }]);

      await service.run(adapter, id(), 'pmuUndo', {}, actor);

      const [filter, update, options] = model.updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: id(), form_status_id: 15 });
      expect(update.$set).toMatchObject({ form_status_id: 8, pmuDecision: null });
      expect(options.arrayFilters).toBeUndefined();
    });
  });

  describe('once-ever forms (PFMS submitted once for every year)', () => {
    const cleared = (year: unknown) =>
      (redis.del.mock.calls as unknown[][]).filter(([key]) => String(key).includes(String(year)));

    it('serialises with, and refreshes, every cycle year and every year whose letters hold the ULB', async () => {
      const [nextYear, lockedYear] = [oid(), oid()];
      years = [
        { _id: raw['design_year'] as Types.ObjectId, year: '2026-27' },
        { _id: nextYear, year: '2027-28' },
        { _id: oid(), year: '2025-26' },
      ];
      adapter.lockYearOf = () => null;
      claimLocks.find.mockResolvedValue(DRAFT_LOCK);
      claimLocks.lockYears.mockResolvedValue([raw['design_year'], lockedYear]);

      await service.run(adapter, id(), 'pmuReturn', { note: 'Wrong IFSC code', docIds: ['balance-sheet'] }, actor);

      expect(claimLocks.find.mock.calls[0][1]).toBeNull();
      const guardYears = undoGuard.touchClaimUndoGuard.mock.calls.map(([, year]) => String(year));
      expect(guardYears[0]).toBe(String(raw['design_year']));
      expect(guardYears.slice(1)).toEqual([String(nextYear), String(lockedYear)].sort());
      expect(cleared(nextYear)).toHaveLength(1);
      expect(cleared(lockedYear)).toHaveLength(1);
    });

    it('takes no guard on an approval but still refreshes every cycle year', async () => {
      const nextYear = oid();
      years = [{ _id: nextYear, year: '2027-28' }];
      adapter.lockYearOf = () => null;

      await service.run(adapter, id(), 'pmuApprove', {}, actor);

      expect(undoGuard.touchClaimUndoGuard).not.toHaveBeenCalled();
      expect(cleared(nextYear)).toHaveLength(1);
    });

    it('refreshes every cycle year after a bulk approval', async () => {
      const nextYear = oid();
      years = [{ _id: nextYear, year: '2027-28' }];
      adapter.lockYearOf = () => null;

      await service.runBulkPmuApprove(adapter, [id()], actor, 'batch-oe');

      expect(cleared(nextYear)).toHaveLength(1);
    });
  });

  describe('contention retry', () => {
    const writeConflict = () => Object.assign(new Error('WriteConflict'), { code: 112 });
    const pmuReturn = () =>
      service.run(adapter, id(), 'pmuReturn', { note: 'Fix the sheet', docIds: ['balance-sheet'] }, actor);

    it('re-runs the transaction when the State guard was busy', async () => {
      undoGuard.touchClaimUndoGuard.mockRejectedValueOnce(new ClaimGuardBusyException());

      await expect(pmuReturn()).resolves.toMatchObject({ toStatus: 14 });
      expect(session.startTransaction).toHaveBeenCalledTimes(2);
      expect(model.updateOne).toHaveBeenCalledTimes(1);
    });

    it('re-runs the transaction after a write conflict on the form', async () => {
      model.updateOne.mockRejectedValueOnce(writeConflict());

      await expect(pmuReturn()).resolves.toMatchObject({ toStatus: 14 });
      expect(model.updateOne).toHaveBeenCalledTimes(2);
    });

    it('gives up after five tries with the same 409 as before', async () => {
      undoGuard.touchClaimUndoGuard.mockRejectedValue(new ClaimGuardBusyException());
      await expect(pmuReturn()).rejects.toThrow('This state is being updated by another action. Please try again.');
      expect(undoGuard.touchClaimUndoGuard).toHaveBeenCalledTimes(5);

      undoGuard.touchClaimUndoGuard.mockResolvedValue(undefined);
      model.updateOne.mockRejectedValue(writeConflict());
      await expect(pmuReturn()).rejects.toThrow(ULB_FORM_CHANGED_MESSAGE);
    });

    it('does not re-run a refusal or a status pin', async () => {
      claimLocks.find.mockResolvedValue(SUBMITTED_LOCK);
      await expect(pmuReturn()).rejects.toThrow(/submitted claim letter/);
      expect(session.startTransaction).toHaveBeenCalledTimes(1);

      claimLocks.find.mockResolvedValue(NO_LOCKS);
      await expect(
        service.run(adapter, id(), 'pmuApprove', { expectedStatus: FORM_STATUS.RETURNED_BY_PMU }, actor),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(session.startTransaction).toHaveBeenCalledTimes(2);
    });
  });

  describe('stateUndo', () => {
    it('refuses while the ULB is in a claim letter, naming the letter without PMU or the SO', async () => {
      claimLocks.find.mockResolvedValue(SUBMITTED_LOCK);
      await expect(service.run(adapter, id(), 'stateUndo', {}, actor)).rejects.toThrow(
        "This ULB is in a submitted claim letter (Installment 1, Batch 1, Under Review by MoHUA), so this approval can't be undone while it is in that letter.",
      );
    });

    it('moves 8 -> 3 with the form undo fields, and logs 10 then 3', async () => {
      await service.run(adapter, id(), 'stateUndo', {}, actor);

      expect(model.updateOne.mock.calls[0][1].$set).toMatchObject({ form_status_id: 3, stateDecision: null });
      expect(logged().map((e) => [e.actorStage, e.toStatus])).toEqual([
        ['STATE', FORM_STATUS.UNDO],
        ['STATE', FORM_STATUS.UNDER_REVIEW_BY_STATE],
      ]);
    });
  });

  describe('runBulkPmuApprove', () => {
    it('approves what is still at 8 inside the scope, skips the rest, one batchId on every log row', async () => {
      const ids = [oid(), oid(), oid()];
      model.find.mockReturnValue(chain([raw]));
      model.updateMany.mockResolvedValue({ modifiedCount: 1 });

      const result = await service.runBulkPmuApprove(adapter, ids, actor, 'batch-1', {
        design_year: raw['design_year'],
      });

      expect(result).toEqual({ approved: 1, skipped: 2, failed: 0 });
      expect(model.find.mock.calls[0][0]).toMatchObject({
        sectionType: 'audited',
        design_year: raw['design_year'],
        form_status_id: 8,
      });
      expect(model.updateMany.mock.calls[0][1].$set.pmuDecision).toMatchObject({ status: 'APPROVED', stage: 'PMU' });
      expect(logged()).toEqual([expect.objectContaining({ toStatus: 15, batchId: 'batch-1' })]);
    });

    it('retries a conflicting chunk once, then counts it as failed', async () => {
      model.updateMany.mockResolvedValue({ modifiedCount: 0 });

      const result = await service.runBulkPmuApprove(adapter, [oid()], actor, 'batch-2');

      expect(model.updateMany).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ approved: 0, skipped: 0, failed: 1 });
      expect(adapter.writeLogs).not.toHaveBeenCalled();
    });

    it('keeps earlier chunks, counts the rest as failed and still clears the cache on an unexpected error', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const ids = Array.from({ length: BULK_CHUNK_SIZE + 3 }, () => oid());
      model.find.mockReturnValueOnce(chain([raw])).mockImplementation(() => {
        throw new Error('connection reset');
      });

      const result = await service.runBulkPmuApprove(adapter, ids, actor, 'batch-3');

      expect(result).toEqual({ approved: 1, skipped: BULK_CHUNK_SIZE - 1, failed: 3 });
      expect(redis.del).toHaveBeenCalled();
    });
  });

  describe('refusal (read-only)', () => {
    it('explains a refused action without writing or touching the guard', async () => {
      claimLocks.find.mockResolvedValue(SUBMITTED_LOCK);
      const record = await service.load(adapter, { _id: id() });

      await expect(service.refusal(adapter, record!, 'stateUndo')).resolves.toMatch(/approval can't be undone/);
      await expect(service.refusal(adapter, record!, 'pmuApprove')).resolves.toBeNull();
      expect(undoGuard.touchClaimUndoGuard).not.toHaveBeenCalled();
      expect(model.updateOne).not.toHaveBeenCalled();
    });
  });
});
