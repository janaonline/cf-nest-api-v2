import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { UlbFormsPmuWorklistService } from './ulb-forms-pmu-worklist.service';

const oid = () => new Types.ObjectId();
const limitSpy = jest.fn();
const found = <T>(value: T): unknown => ({
  limit: (n: number) => {
    limitSpy(n);
    return found(value);
  },
  sort: () => found(value),
  lean: () => ({ exec: () => Promise.resolve(value) }),
});

type Stage = Record<string, any>;
const listPipelineOf = (aggregate: jest.Mock): Stage[] =>
  aggregate.mock.calls.find(([p]) => '$facet' in p[p.length - 1])![0] as Stage[];
const facetOf = (pipeline: Stage[]) => pipeline[pipeline.length - 1].$facet;
const beforeFacet = (pipeline: Stage[]) => pipeline.slice(0, -1);

describe('UlbFormsPmuWorklistService', () => {
  const yearId = oid();
  const inactiveUlb = oid();
  const ineligibleType = oid();
  let aggregate: jest.Mock;
  let ulbFind: jest.Mock;
  let letterByUlb: jest.Mock;
  let stateFind: jest.Mock;
  const stateA = oid();
  const stateB = oid();
  let service: UlbFormsPmuWorklistService;
  const adapter = {
    formId: 30,
    label: 'Audited Annual Accounts',
    statusField: 'form_status_id',
    baseFilter: { sectionType: 'audited' },
    yearFilter: (y: Types.ObjectId) => ({ design_year: y }),
    model: {} as { aggregate: jest.Mock },
  };

  beforeEach(() => {
    aggregate = jest.fn((pipeline: Record<string, unknown>[]) =>
      Promise.resolve(
        '$group' in pipeline[pipeline.length - 1]
          ? [
              { _id: FORM_STATUS.APPROVED_BY_STATE, n: 4 },
              { _id: FORM_STATUS.UNDER_REVIEW_BY_SO, n: 2 },
              { _id: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, n: 1 },
              { _id: FORM_STATUS.RETURNED_BY_SO, n: 3 },
            ]
          : [{ total: [{ n: 4 }], rows: [] }],
      ),
    );
    adapter.model = { aggregate };
    ulbFind = jest.fn((filter: { $or: Record<string, unknown>[] }) =>
      found('isActive' in filter.$or[0] ? [{ _id: inactiveUlb }] : [{ _id: oid() }]),
    );
    letterByUlb = jest.fn().mockResolvedValue(new Map());
    stateFind = jest.fn(() => found([{ _id: stateA }, { _id: stateB }]));
    limitSpy.mockClear();
    service = new UlbFormsPmuWorklistService(
      { find: ulbFind } as never,
      { find: stateFind } as never,
      { collection: { name: 'xvifc_eligibility_exemptions' } } as never,
      { getIneligibleUlbTypeIds: jest.fn().mockResolvedValue([ineligibleType]) } as never,
      { letterByUlb } as never,
    );
  });

  it('counts the summary by the status field, across every status', async () => {
    const result = await service.list(adapter as never, String(yearId), { formId: 30 } as never);

    const summaryPipeline = aggregate.mock.calls.find(([p]) => '$group' in p[p.length - 1])![0];
    expect(summaryPipeline[1].$group._id).toBe('$form_status_id');
    expect(summaryPipeline[0].$match).not.toHaveProperty('form_status_id');
    expect(result.summary).toEqual({ pending: 4, approved: 2, returned: 0, withMohua: 1, soReturned: 3, total: 10 });
  });

  it('leaves out inactive and ineligible ULBs by id, without joining ulbs before paging', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30 } as never);

    const [listPipeline] = aggregate.mock.calls.find(([p]) => '$facet' in p[p.length - 1])!;
    expect(listPipeline[0].$match).toMatchObject({
      sectionType: 'audited',
      design_year: yearId,
      form_status_id: { $in: [FORM_STATUS.APPROVED_BY_STATE] },
      ulb: { $nin: [inactiveUlb] },
    });
    expect(beforeFacet(listPipeline).some((stage: Stage) => '$lookup' in stage)).toBe(false);
    expect(ulbFind.mock.calls[0][0].$or).toEqual([{ isActive: { $ne: true } }, { ulbType: { $in: [ineligibleType] } }]);
  });

  it('joins before paging only when sorting by a joined name', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, sortBy: 'ulbName' } as never);

    expect(beforeFacet(listPipelineOf(aggregate)).some((stage) => '$lookup' in stage)).toBe(true);
  });

  it('narrows to the searched ULBs on top of the exclusions', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, search: 'Nagar' } as never);

    const [listPipeline] = aggregate.mock.calls.find(([p]) => '$facet' in p[p.length - 1])!;
    expect(listPipeline[0].$match.ulb).toEqual({ $nin: [inactiveUlb], $in: [expect.any(Types.ObjectId)] });
  });

  it('reads the inactive/ineligible exclusion once per request, shared by the list and the summary', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, search: 'Nagar' } as never);

    const exclusionReads = ulbFind.mock.calls.filter(([f]) => 'isActive' in f.$or[0]);
    expect(exclusionReads).toHaveLength(1);
    expect(ulbFind).toHaveBeenCalledTimes(2);
    const summaryPipeline = aggregate.mock.calls.find(([p]) => '$group' in p[p.length - 1])![0];
    expect(summaryPipeline[0].$match.ulb).toEqual({ $nin: [inactiveUlb] });
  });

  it('does not cut a search that matches many ULBs', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, search: 'a' } as never);
    expect(limitSpy).not.toHaveBeenCalled();
  });

  it("sorts by State name through each State's rank, without joining before paging", async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, sortBy: 'stateName' } as never);

    const listPipeline = listPipelineOf(aggregate);
    expect(listPipeline).toContainEqual({
      $addFields: { stateRank: { $indexOfArray: [[stateA, stateB], '$state'] } },
    });
    expect(beforeFacet(listPipeline).some((stage) => '$lookup' in stage)).toBe(false);
    expect(facetOf(listPipeline).rows[0]).toEqual({ $sort: { stateRank: 1, _id: 1 } });
  });

  it("shows the letter that holds each row's ULB in the worklist's own year, with its stage and link ids", async () => {
    const ulb = oid();
    aggregate.mockImplementation((pipeline: Record<string, unknown>[]) =>
      Promise.resolve(
        '$group' in pipeline[pipeline.length - 1]
          ? []
          : [{ total: [{ n: 1 }], rows: [{ _id: oid(), ulb, censusCode: null, sbCode: 'SB-7' }] }],
      ),
    );
    const letter = { id: 'l-1', stateId: 's-1', installment: 1, batchNumber: 2, status: 5, submitted: true };
    letterByUlb.mockResolvedValue(new Map([[String(ulb), letter]]));

    const result = await service.list(adapter as never, String(yearId), { formId: 30 } as never);

    expect(letterByUlb).toHaveBeenCalledWith([ulb], yearId);
    expect(result.rows[0]).toMatchObject({ censusCode: null, sbCode: 'SB-7', letter });
  });

  it('matches a search on the SB code too', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, search: 'SB-7' } as never);

    const searchRead = ulbFind.mock.calls.find(([f]) => !('isActive' in f.$or[0]))![0];
    expect(searchRead.$or).toContainEqual({ sbCode: expect.any(RegExp) });
  });

  it('says when the list was read, taken before the reads, for bulk approve to send back', async () => {
    const before = Date.now();
    const result = await service.list(adapter as never, String(yearId), { formId: 30 } as never);

    expect(result.asOf).toBeInstanceOf(Date);
    expect(result.asOf.getTime()).toBeGreaterThanOrEqual(before);
    expect(result.asOf.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('lists forms at the earlier stages and auto exemptions, with no exemption requests unless asked', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, status: [3, 4, 12] } as never);

    const listPipeline = listPipelineOf(aggregate);
    expect(listPipeline[0].$match.form_status_id).toEqual({ $in: [3, 4, 12] });
    expect(listPipeline.some((stage) => '$unionWith' in stage)).toBe(false);
  });

  it("adds the form's exemption requests from their own collection, in the same ULB and State scope", async () => {
    const stateId = String(stateA);
    await service.list(adapter as never, String(yearId), {
      formId: 30,
      stateId,
      search: 'Nagar',
      exemptionStatus: [5, 6],
    } as never);

    const listPipeline = listPipelineOf(aggregate);
    // Requests alone: the form part matches nothing.
    expect(listPipeline[0].$match.form_status_id).toEqual({ $in: [] });
    const { coll, pipeline } = listPipeline.find((stage) => '$unionWith' in stage)!.$unionWith;
    expect(coll).toBe('xvifc_eligibility_exemptions');
    expect(pipeline[0].$match).toEqual({
      year: yearId,
      ulb: { $nin: [inactiveUlb], $in: [expect.any(Types.ObjectId)], $ne: null },
      state: stateA,
      isActive: true,
      isDeleted: false,
      'data.formId': 30,
    });
    expect(pipeline[2].$match).toEqual({ 'data.formId': 30, 'data.currentFormStatus': { $in: [5, 6] } });
    expect(pipeline[3].$project).toMatchObject({
      status: { $literal: null },
      exemptionStatus: '$data.currentFormStatus',
    });
  });

  it('lists both when both filters are given', async () => {
    await service.list(adapter as never, String(yearId), {
      formId: 30,
      status: [8],
      exemptionStatus: [5, 6, 7],
    } as never);

    const listPipeline = listPipelineOf(aggregate);
    expect(listPipeline[0].$match.form_status_id).toEqual({ $in: [8] });
    expect(listPipeline.some((stage) => '$unionWith' in stage)).toBe(true);
  });

  it("shows the State's date only for an approval, as a return also sets it", async () => {
    await service.list(adapter as never, String(yearId), { formId: 30 } as never);

    const { $project } = listPipelineOf(aggregate)[1];
    expect($project.status).toBe('$form_status_id');
    expect($project.stateApprovedAt).toEqual({
      $cond: [{ $eq: ['$stateDecision.status', 'APPROVED'] }, '$stateDecision.decidedAt', null],
    });
  });

  it('sorts rows without the date last, in either direction', async () => {
    await service.list(adapter as never, String(yearId), { formId: 30, sortDir: 'desc' } as never);

    const [noDate, sort] = facetOf(listPipelineOf(aggregate)).rows;
    expect(noDate.$addFields.noDate.$cond[0]).toEqual({ $eq: [{ $ifNull: ['$stateApprovedAt', null] }, null] });
    expect(sort).toEqual({ $sort: { noDate: 1, stateApprovedAt: -1, _id: 1 } });
  });

  it('labels auto exemptions, exemption requests and the earlier stages', async () => {
    const row = (status: number | null, exemptionStatus: number | null) => ({
      _id: oid(),
      ulb: oid(),
      state: oid(),
      status,
      exemptionStatus,
    });
    aggregate.mockImplementation((pipeline: Record<string, unknown>[]) =>
      Promise.resolve(
        '$group' in pipeline[pipeline.length - 1]
          ? []
          : [
              {
                total: [{ n: 6 }],
                rows: [row(12, null), row(null, 5), row(null, 6), row(null, 7), row(4, null), row(8, null)],
              },
            ],
      ),
    );

    const result = await service.list(adapter as never, String(yearId), { formId: 30 } as never);

    expect(result.rows.map((r) => r.statusLabel)).toEqual([
      'Exempted (Auto)',
      'Exemption Under Review',
      'Exemption Rejected',
      'Exemption Approved',
      'Returned by State',
      'Pending PMU Review',
    ]);
    expect(result.rows[1]).toMatchObject({ status: null, exemptionStatus: 5 });
  });

  it('adds the caller\'s extra filter to the "select all" match', async () => {
    aggregate.mockResolvedValue([{ ids: [], total: [] }]);
    const listedBefore = { 'stateDecision.decidedAt': { $lte: new Date('2026-12-17T05:00:00Z') } };

    await service.pendingIds(adapter as never, String(yearId), {}, [], 5000, listedBefore);

    expect(aggregate.mock.calls[0][0][0].$match).toMatchObject({ form_status_id: { $in: [8] }, ...listedBefore });
  });
});
