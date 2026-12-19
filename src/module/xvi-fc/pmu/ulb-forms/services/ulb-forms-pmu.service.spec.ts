import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { PMU_REVIEW_OFF_MESSAGE } from '../ulb-forms-pmu.constants';
import { UlbFormsPmuService } from './ulb-forms-pmu.service';

const oid = () => new Types.ObjectId();
const chain = <T>(value: T) => ({ lean: () => ({ exec: () => Promise.resolve(value) }) });

describe('UlbFormsPmuService', () => {
  const yearId = oid();
  const pmu = {
    _id: oid().toString(),
    role: 'MOHUA_PMU',
    scope: Scope.PMU,
    xviFcSubrole: 'reviewer',
  } as unknown as AuthUser;
  const gate = (formId: number, statuses: number[]) => ({
    formId,
    claimEligibility: { acceptedFormStatuses: statuses },
  });
  const adapter = (formId: number, label: string) => ({
    formId,
    label,
    yearField: 'design_year',
    baseFilter: {},
    model: { distinct: jest.fn(() => ({ exec: () => Promise.resolve(recordYears) })) },
    yearFilter: (y: Types.ObjectId) => ({ design_year: y }),
    pickableDocIds: jest.fn().mockResolvedValue(['balance-sheet']),
  });

  let sources: unknown[];
  let sourcesByYear: Map<string, unknown[]>;
  let recordYears: Types.ObjectId[];
  let adapters: ReturnType<typeof adapter>[];
  let workflow: Record<string, jest.Mock>;
  let worklist: Record<string, jest.Mock>;
  let notifications: { notifyReturnedByMohua: jest.Mock };
  let service: UlbFormsPmuService;
  let record: Record<string, unknown>;

  beforeEach(() => {
    sources = [gate(30, [15, 5, 7]), gate(33, [8, 5, 7])];
    sourcesByYear = new Map();
    recordYears = [yearId];
    record = { _id: oid(), ulb: oid(), yearId, status: FORM_STATUS.APPROVED_BY_STATE, raw: {}, pmuDecision: null };
    workflow = {
      load: jest.fn().mockResolvedValue(record),
      run: jest.fn().mockResolvedValue({ record, fromStatus: 8, toStatus: 15 }),
      refusal: jest.fn().mockResolvedValue(null),
      runBulkPmuApprove: jest.fn().mockResolvedValue({ approved: 2, skipped: 0, failed: 0 }),
    };
    worklist = { pendingIds: jest.fn().mockResolvedValue({ ids: [oid(), oid()], total: 7 }) };
    notifications = { notifyReturnedByMohua: jest.fn().mockResolvedValue(undefined) };
    adapters = [adapter(30, 'Audited Annual Accounts'), adapter(33, 'PFMS Account')];
    service = new UlbFormsPmuService(
      adapters as never,
      workflow as never,
      worklist as never,
      {
        findEnabledClaimEligibilitySources: jest.fn((y: string) => Promise.resolve(sourcesByYear.get(y) ?? sources)),
      } as never,
      notifications as never,
      {
        findById: jest.fn(() => ({ select: () => chain({ name: 'P. Reviewer' }), ...chain({ name: 'P. Reviewer' }) })),
      } as never,
      { findById: jest.fn(() => chain({ _id: oid(), name: 'Test ULB', code: 'T-1', state: oid() })) } as never,
    );
  });

  it('lists only forms whose gate includes 15 (D16)', async () => {
    const result = await service.getForms(String(yearId), pmu);
    expect(result.data).toEqual([{ formId: 30, label: 'Audited Annual Accounts' }]);
  });

  it('refuses an action with 409 while the form is not switched on, before any write', async () => {
    await expect(
      service.approve(33, String(record._id), { expectedStatus: 8 }, pmu, '1.1.1.1', 'jest'),
    ).rejects.toThrow(new ConflictException(PMU_REVIEW_OFF_MESSAGE));
    expect(workflow.run).not.toHaveBeenCalled();
  });

  it('refuses a non-PMU user', async () => {
    const state = { ...pmu, scope: Scope.STATE } as AuthUser;
    await expect(
      service.approve(30, String(record._id), { expectedStatus: 8 }, state, '1.1.1.1', 'jest'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a Portal Admin: only PMU users decide ULB forms', async () => {
    const admin = { _id: oid().toString(), role: 'ADMIN', scope: Scope.ADMIN } as unknown as AuthUser;

    await expect(service.approve(30, String(record._id), { expectedStatus: 8 }, admin, '', '')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      service.bulkApprove({ formId: 30, yearId: String(yearId), ids: [String(oid())] } as never, admin, '', ''),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(workflow.run).not.toHaveBeenCalled();
    expect(workflow.runBulkPmuApprove).not.toHaveBeenCalled();
  });

  it('lets a Portal Admin view the review page, with every action off', async () => {
    const admin = { _id: oid().toString(), role: 'ADMIN', scope: Scope.ADMIN } as unknown as AuthUser;

    const result = await service.getUlbReview(String(oid()), String(yearId), admin);

    expect(result.data.forms.find((f) => f.formId === 30)!.permissions).toEqual({
      canApprove: false,
      canReturn: false,
      canUndo: false,
    });
  });

  it('refuses a form that is not in PMU review', async () => {
    await expect(service.approve(32, String(record._id), { expectedStatus: 8 }, pmu, '', '')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('approves through the engine with the page status and State approval time, in PMU wording', async () => {
    const stateAt = '2026-12-10T06:30:00.000Z';
    const result = await service.approve(
      30,
      String(record._id),
      { expectedStatus: 8, expectedStateDecidedAt: stateAt },
      pmu,
      '1.1.1.1',
      'jest',
    );

    expect(workflow.run).toHaveBeenCalledWith(
      expect.objectContaining({ formId: 30 }),
      record._id,
      'pmuApprove',
      { expectedStatus: 8, expectedStateDecidedAt: stateAt },
      expect.objectContaining({ user: pmu, ipAddress: '1.1.1.1' }),
    );
    expect(result.data).toEqual({ currentFormStatus: 15, currentFormStatusLabel: expect.any(String) });
  });

  it('emails the ULB after a return, with the trimmed remark', async () => {
    workflow.run.mockResolvedValue({ record, fromStatus: 8, toStatus: 14 });

    await service.returnForm(
      30,
      String(record._id),
      {
        expectedStatus: 8,
        expectedStateDecidedAt: null,
        remark: '  Balance sheet is unsigned  ',
        docIds: ['balance-sheet'],
      },
      pmu,
      '',
      '',
    );

    expect(workflow.run.mock.calls[0][3]).toEqual({
      expectedStatus: 8,
      expectedStateDecidedAt: null,
      note: 'Balance sheet is unsigned',
      docIds: ['balance-sheet'],
    });
    expect(notifications.notifyReturnedByMohua).toHaveBeenCalledWith({
      ulbId: record.ulb,
      formName: 'Audited Annual Accounts',
      note: 'Balance sheet is unsigned',
    });
  });

  it('sends no email when the return was refused', async () => {
    workflow.run.mockRejectedValue(new ConflictException('changed'));
    await expect(
      service.returnForm(
        30,
        String(record._id),
        { expectedStatus: 8, remark: 'Balance sheet is unsigned' },
        pmu,
        '',
        '',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(notifications.notifyReturnedByMohua).not.toHaveBeenCalled();
  });

  it('tells the worklist whether the user may approve', async () => {
    const worklistData = { rows: [], total: 0 };
    worklist['list'] = jest.fn().mockResolvedValue(worklistData);

    const reviewer = await service.getWorklist(String(yearId), { formId: 30 } as never, pmu);
    const viewer = await service.getWorklist(
      String(yearId),
      { formId: 30 } as never,
      {
        ...pmu,
        xviFcSubrole: 'viewer',
      } as AuthUser,
    );

    expect(reviewer.data).toEqual({ ...worklistData, canApprove: true });
    expect(viewer.data).toEqual({ ...worklistData, canApprove: false });
  });

  describe('bulkApprove', () => {
    const listedClause = {
      $or: [
        { 'stateDecision.decidedAt': { $lte: new Date('2026-12-17T05:00:00.000Z') } },
        { 'stateDecision.decidedAt': { $not: { $type: 'date' } } },
      ],
    };
    const listedBefore = { $and: [listedClause] };
    const bulkScope = () => (workflow.runBulkPmuApprove.mock.calls[0] as unknown[])[4];

    it('needs exactly one of ids or selectAllMatching', async () => {
      await expect(service.bulkApprove({ formId: 30, yearId: String(yearId) } as never, pmu, '', '')).rejects.toThrow(
        /either ids or selectAllMatching/,
      );
      await expect(
        service.bulkApprove(
          { formId: 30, yearId: String(yearId), ids: [String(oid())], selectAllMatching: {} } as never,
          pmu,
          '',
          '',
        ),
      ).rejects.toThrow(/either ids or selectAllMatching/);
    });

    it('refuses excludeIds without selectAllMatching', async () => {
      await expect(
        service.bulkApprove(
          { formId: 30, yearId: String(yearId), ids: [String(oid())], excludeIds: [String(oid())] } as never,
          pmu,
          '',
          '',
        ),
      ).rejects.toThrow(/excludeIds only works/);
    });

    it('refuses while the form is not switched on', async () => {
      await expect(
        service.bulkApprove({ formId: 33, yearId: String(yearId), ids: [String(oid())] } as never, pmu, '', ''),
      ).rejects.toThrow(PMU_REVIEW_OFF_MESSAGE);
      expect(workflow.runBulkPmuApprove).not.toHaveBeenCalled();
    });

    it('resolves "select all" on the server, capped, scoped to the year, and reports what is left', async () => {
      const result = await service.bulkApprove(
        {
          formId: 30,
          yearId: String(yearId),
          listedAt: '2026-12-17T05:00:00.000Z',
          selectAllMatching: { stateId: String(oid()) },
          excludeIds: [],
        } as never,
        pmu,
        '',
        '',
      );

      expect(worklist.pendingIds).toHaveBeenCalledWith(
        expect.objectContaining({ formId: 30 }),
        String(yearId),
        expect.objectContaining({ stateId: expect.any(String) }),
        [],
        5000,
        listedBefore,
      );
      const [, ids, , batchId, scope] = workflow.runBulkPmuApprove.mock.calls[0];
      expect(ids).toHaveLength(2);
      expect(scope).toEqual({ design_year: yearId, ...listedBefore });
      expect(result.data).toEqual({ approved: 2, skipped: 0, failed: 0, remaining: 5, batchId });
    });

    it('de-duplicates ticked ids, and skips any the State approved after the list loaded', async () => {
      const id = String(oid());
      await service.bulkApprove(
        { formId: 30, yearId: String(yearId), listedAt: '2026-12-17T05:00:00.000Z', ids: [id, id] } as never,
        pmu,
        '',
        '',
      );
      expect(workflow.runBulkPmuApprove.mock.calls[0][1]).toHaveLength(1);
      expect(workflow.runBulkPmuApprove.mock.calls[0][4]).toEqual({ design_year: yearId, ...listedBefore });
    });

    it("keeps PFMS's own year $or next to the listedAt rule", async () => {
      sources = [gate(30, [15, 5, 7]), gate(33, [15, 5, 7])];
      const yearOr = { $or: [{ designYear: yearId }, { submissionScope: 'ONCE_EVER' }] };
      adapters[1].yearFilter = () => yearOr as never;
      await service.bulkApprove(
        { formId: 33, yearId: String(yearId), listedAt: '2026-12-17T05:00:00.000Z', ids: [String(oid())] } as never,
        pmu,
        '',
        '',
      );
      expect(bulkScope()).toEqual({ ...yearOr, ...listedBefore });
    });

    it('skips once-ever records from a year whose review is off, as a single approve would', async () => {
      const [offYear, onYear] = [oid(), oid()];
      recordYears = [yearId, offYear, onYear];
      sourcesByYear.set(String(offYear), [gate(30, [8, 5, 7])]);
      sourcesByYear.set(String(onYear), [gate(30, [15, 5, 7])]);
      await service.bulkApprove(
        {
          formId: 30,
          yearId: String(yearId),
          listedAt: '2026-12-17T05:00:00.000Z',
          selectAllMatching: {},
          excludeIds: [],
        } as never,
        pmu,
        '',
        '',
      );
      const extra = { $and: [listedClause, { design_year: { $nin: [offYear] } }] };
      expect((worklist.pendingIds.mock.calls[0] as unknown[])[5]).toEqual(extra);
      expect(bulkScope()).toEqual({ design_year: yearId, ...extra });
    });
  });

  describe('getUlbReview', () => {
    it('lets MoHUA view but not act, and says why', async () => {
      const mohua = { ...pmu, scope: Scope.MOHUA } as AuthUser;
      const result = await service.getUlbReview(String(oid()), String(yearId), mohua);

      const aa = result.data.forms.find((f) => f.formId === 30)!;
      expect(aa.permissions).toEqual({ canApprove: false, canReturn: false, canUndo: false });
      expect(workflow.refusal).not.toHaveBeenCalled();
    });

    it('lets a PMU viewer see the form but not act', async () => {
      const viewer = { ...pmu, xviFcSubrole: 'viewer' } as AuthUser;
      const result = await service.getUlbReview(String(oid()), String(yearId), viewer);

      expect(result.data.forms.find((f) => f.formId === 30)!.permissions?.canApprove).toBe(false);
    });

    it("gives PMU each action's refusal reason and the pickable documents at 8", async () => {
      workflow.refusal.mockImplementation((_a, _r, action: string) =>
        Promise.resolve(action === 'pmuUndo' ? 'This form was not decided by PMU.' : null),
      );

      const result = await service.getUlbReview(String(oid()), String(yearId), pmu);

      const aa = result.data.forms.find((f) => f.formId === 30)!;
      expect(aa.permissions).toEqual({ canApprove: true, canReturn: true, canUndo: false });
      expect(aa.blockedReasons?.undo).toBe('This form was not decided by PMU.');
      expect(aa.pickableDocIds).toEqual(['balance-sheet']);
      // PFMS is registered but not switched on: shown, never actionable.
      const pfms = result.data.forms.find((f) => f.formId === 33)!;
      expect(pfms.reviewOn).toBe(false);
      expect(pfms.permissions?.canApprove).toBe(false);
    });

    it('still loads when the document settings cannot be read, with nothing pickable', async () => {
      adapters[0].pickableDocIds.mockRejectedValue(new Error('formjson down'));

      const result = await service.getUlbReview(String(oid()), String(yearId), pmu);

      expect(result.data.forms.find((f) => f.formId === 30)!.pickableDocIds).toEqual([]);
    });
  });
});
