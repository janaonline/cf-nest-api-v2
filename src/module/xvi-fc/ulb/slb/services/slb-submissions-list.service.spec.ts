import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { SlbSubmissionsListService, type SlbSubmissionsListQuery } from './slb-submissions-list.service';

function chain<T>(value: T) {
  const c: Record<string, jest.Mock> = {};
  for (const m of ['lean', 'sort', 'skip', 'limit', 'select']) c[m] = jest.fn(() => c);
  c['exec'] = jest.fn().mockResolvedValue(value);
  return c;
}

const oid = () => new Types.ObjectId();
const yearOid = oid();
const stateOid = oid();
const utState = oid();
const cantonmentType = oid();

type Filter = Record<string, unknown>;

/** First argument of a mock's nth call, typed for the assertion. */
const firstArg = <T>(mock: jest.Mock, call = 0): T => (mock.mock.calls as unknown[][])[call][0] as T;

describe('SlbSubmissionsListService', () => {
  let formModel: Record<string, jest.Mock>;
  let ulbModel: Record<string, jest.Mock>;
  let yearModel: { findById: jest.Mock };
  let stateModel: { find: jest.Mock };
  let resolveBulk: jest.Mock;
  let resolveDiscretionaryForYear: jest.Mock;
  let service: SlbSubmissionsListService;
  /** What each ulbModel.find call returns, picked by the filter's shape. */
  let ulbFinds: { excluded: unknown[]; matched: unknown[]; candidates: unknown[]; page: unknown[] };

  const query = (overrides: Partial<SlbSubmissionsListQuery> = {}): SlbSubmissionsListQuery => ({
    designYearId: yearOid.toString(),
    stateId: null,
    page: 1,
    pageSize: 10,
    ...overrides,
  });

  const findCall = (pick: (filter: Filter) => boolean) =>
    ulbModel.find.mock.calls.find(([filter]) => pick(filter as Filter)) as [Filter, Filter] | undefined;

  beforeEach(() => {
    ulbFinds = { excluded: [], matched: [], candidates: [], page: [] };
    formModel = {
      aggregate: jest.fn(() => chain([])),
      distinct: jest.fn(() => chain([])),
      find: jest.fn(() => chain([])),
    };
    ulbModel = {
      countDocuments: jest.fn(() => chain(0)),
      aggregate: jest.fn(() => chain([])),
      find: jest.fn((filter: Filter) => {
        if ('$and' in filter) return chain(ulbFinds.candidates);
        if ('_id' in filter) return chain(ulbFinds.page);
        if ('isActive' in filter) return chain(ulbFinds.matched);
        return chain(ulbFinds.excluded);
      }),
    };
    yearModel = { findById: jest.fn(() => chain({ _id: yearOid, year: '2026-27' })) };
    stateModel = { find: jest.fn(() => chain([{ _id: utState }])) };
    resolveBulk = jest.fn().mockResolvedValue(new Map());
    resolveDiscretionaryForYear = jest.fn().mockResolvedValue(new Map());
    service = new SlbSubmissionsListService(
      formModel as never,
      ulbModel as never,
      yearModel as never,
      stateModel as never,
      { getIneligibleUlbTypeIds: jest.fn().mockResolvedValue([cantonmentType]) } as never,
      { resolveBulk, resolveDiscretionaryForYear } as never,
      { getStatusLabels: jest.fn().mockResolvedValue({ [FORM_STATUS.RETURNED_BY_STATE]: 'Returned' }) } as never,
    );
  });

  describe('paging the SLB documents first (a document status, sorted by last update)', () => {
    it('pages the documents on the index, then reads only that page of ULBs', async () => {
      const [ulbA, ulbB] = [oid(), oid()];
      const [formA, formB] = [oid(), oid()];
      const adc = oid();
      const newer = new Date('2026-11-25');
      const older = new Date('2026-11-20');
      formModel.find.mockReturnValue(
        chain([
          { _id: formB, ulb: ulbB, currentFormStatus: 8, updatedAt: newer },
          { _id: formA, ulb: ulbA, currentFormStatus: 8, updatedAt: older },
        ]),
      );
      ulbFinds.page = [
        // An empty census code falls back to the SB code too (censusCode || sbCode).
        { _id: ulbA, name: 'Agartala', code: 'TR001', censusCode: '', sbCode: 'SB1' },
        { _id: ulbB, name: 'Khowai', code: 'TR002', censusCode: '800002', state: stateOid, adc },
      ];
      formModel.aggregate.mockReturnValue(chain([{ _id: 8, count: 25 }]));

      const result = await service.list(
        query({ status: [8], sortField: 'lastUpdatedAt', sortDirection: 'desc', page: 2 }),
      );

      const [filter] = formModel.find.mock.calls[0] as [Filter];
      expect(filter).toMatchObject({
        year: yearOid,
        isExemptionStub: { $ne: true },
        currentFormStatus: { $in: [8] },
      });
      const pageQuery = formModel.find.mock.results[0].value as Record<string, jest.Mock>;
      expect(pageQuery.sort).toHaveBeenCalledWith({ updatedAt: -1, _id: -1 });
      expect(pageQuery.skip).toHaveBeenCalledWith(10);
      expect(pageQuery.limit).toHaveBeenCalledWith(10);
      expect(findCall((f) => '_id' in f)?.[0]).toEqual({ _id: { $in: [ulbB, ulbA] } });
      expect(ulbModel.aggregate).not.toHaveBeenCalled();

      expect(result.rows).toEqual([
        {
          ulbId: ulbB,
          // From the ULB, so a form without its own `state` still shows its State.
          stateId: stateOid,
          ulbCode: 'TR002',
          censusCode: '800002',
          ulbName: 'Khowai',
          formStatus: 8,
          formStatusLabel: 'Approved by State',
          lastUpdatedAt: newer,
          slbFormId: formB,
          adcId: adc,
          exemptionStatus: null,
        },
        expect.objectContaining({
          ulbId: ulbA,
          stateId: null,
          censusCode: 'SB1',
          ulbName: 'Agartala',
          lastUpdatedAt: older,
          adcId: null,
        }),
      ]);
      expect(result.total).toBe(25);
    });

    it('skips the ULB read when the page is empty, and sorts newest first when no direction is sent', async () => {
      const result = await service.list(query({ status: [8], sortField: 'lastUpdatedAt' }));

      const pageQuery = formModel.find.mock.results[0].value as Record<string, jest.Mock>;
      expect(pageQuery.sort).toHaveBeenCalledWith({ updatedAt: -1, _id: -1 });
      expect(result.rows).toEqual([]);
      expect(findCall((f) => '_id' in f)).toBeUndefined();
    });
  });

  describe('starting from the ULBs', () => {
    it('is used for Not Started, which may have no document, with an indexed join of 2 fields', async () => {
      const exempt = oid();
      ulbFinds.candidates = [{ _id: exempt, startYear: 2026, yearAccess: {} }];
      resolveBulk.mockResolvedValue(new Map([[String(exempt), { exempted: true, source: 'AUTOMATIC' }]]));

      await service.list(query({ status: [FORM_STATUS.NOT_STARTED], sortField: 'lastUpdatedAt' }));

      expect(formModel.find).not.toHaveBeenCalled();
      const pipeline = firstArg<Record<string, Record<string, unknown>>[]>(ulbModel.aggregate);
      expect(pipeline[1].$lookup).toEqual({
        from: 'xvifc_slb_forms',
        localField: '_id',
        foreignField: 'ulb',
        pipeline: [
          { $match: { year: yearOid, isExemptionStub: { $ne: true } } },
          { $project: { currentFormStatus: 1, updatedAt: 1 } },
        ],
        as: 'slbForm',
      });
      const project = pipeline.find((stage) => '$project' in stage)!.$project;
      expect(project['censusCode']).toEqual({
        $cond: [{ $eq: [{ $ifNull: ['$censusCode', ''] }, ''] }, { $ifNull: ['$sbCode', ''] }, '$censusCode'],
      });
      expect(project['formStatus']).toEqual({
        $ifNull: [
          '$slbForm.currentFormStatus',
          { $cond: [{ $in: ['$_id', [exempt]] }, FORM_STATUS.EXEMPTED_ACKNOWLEDGED, FORM_STATUS.NOT_STARTED] },
        ],
      });
      expect(pipeline.find((stage) => '$match' in stage && stage !== pipeline[0])?.$match).toEqual({
        $or: [{ exemptionStatus: null, formStatus: { $in: [FORM_STATUS.NOT_STARTED] } }],
      });
      // Projected before the sort, so no SLB data is held in memory.
      expect(pipeline.findIndex((s) => '$project' in s)).toBeLessThan(pipeline.findIndex((s) => '$sort' in s));
      // No direction sent: newest first, the same default as the documents path.
      expect(pipeline.find((s) => '$sort' in s)?.$sort).toEqual({ lastUpdatedAt: -1, ulbName: 1, ulbId: 1 });
    });

    it("keeps the State page's name and status sorts", async () => {
      await service.list(query({ status: [8], sortField: 'ulbName' }));
      await service.list(query({ sortField: 'formStatus', sortDirection: 'desc' }));

      const sortOf = (call: number) =>
        firstArg<Record<string, unknown>[]>(ulbModel.aggregate, call).find((s) => '$sort' in s)?.$sort;
      expect(sortOf(0)).toEqual({ ulbName: 1, ulbId: 1 });
      expect(sortOf(1)).toEqual({ formStatus: -1, ulbName: 1, ulbId: 1 });
      expect(formModel.find).not.toHaveBeenCalled();
    });

    it('lists every ULB in scope when no status is picked, with the total from the ULB count', async () => {
      ulbModel.countDocuments.mockReturnValue(chain(42));

      const result = await service.list(query({ sortField: 'lastUpdatedAt', sortDirection: 'desc' }));

      const pipeline = firstArg<Record<string, unknown>[]>(ulbModel.aggregate);
      expect(pipeline.filter((s) => '$match' in s)).toHaveLength(1);
      expect(result.total).toBe(42);
    });
  });

  describe('tile counts', () => {
    it('counts documents by status, exempt ULBs without one as Exempted, and the rest as Not Started', async () => {
      const [exemptNoForm, exemptWithForm] = [oid(), oid()];
      ulbModel.countDocuments.mockReturnValue(chain(10));
      formModel.aggregate.mockReturnValue(
        chain([
          { _id: 8, count: 3 },
          { _id: 4, count: 1 },
        ]),
      );
      ulbFinds.candidates = [{ _id: exemptNoForm }, { _id: exemptWithForm }];
      resolveBulk.mockResolvedValue(
        new Map([
          [String(exemptNoForm), { exempted: true }],
          [String(exemptWithForm), { exempted: true }],
        ]),
      );
      formModel.distinct.mockReturnValue(chain([exemptWithForm]));

      const { counts, total } = await service.list(query());

      expect(counts[8]).toBe(3);
      expect(counts[4]).toBe(1);
      expect(counts[FORM_STATUS.EXEMPTED_ACKNOWLEDGED]).toBe(1);
      expect(counts[FORM_STATUS.NOT_STARTED]).toBe(5);
      expect(total).toBe(10);
      expect(firstArg<unknown>(formModel.aggregate)).toEqual([
        { $match: { year: yearOid, isExemptionStub: { $ne: true } } },
        { $group: { _id: '$currentFormStatus', count: { $sum: 1 } } },
      ]);
      expect(formModel.distinct).toHaveBeenCalledWith('ulb', {
        year: yearOid,
        isExemptionStub: { $ne: true },
        ulb: { $in: [exemptNoForm, exemptWithForm] },
      });
    });

    it('sums the selected statuses for the total, and never lets Not Started go below 0', async () => {
      ulbModel.countDocuments.mockReturnValue(chain(1));
      formModel.aggregate.mockReturnValue(
        chain([
          { _id: 4, count: 2 },
          { _id: 16, count: 1 },
        ]),
      );

      const { counts, total } = await service.list(query({ status: [4, 16], sortField: 'lastUpdatedAt' }));

      expect(total).toBe(3);
      expect(counts[FORM_STATUS.NOT_STARTED]).toBe(0);
    });
  });

  describe("the State's discretionary exemption requests", () => {
    const [pendingUlb, approvedUlb, rejectedStarted, rejectedNotStarted, outOfScope] = [
      oid(),
      oid(),
      oid(),
      oid(),
      oid(),
    ];

    beforeEach(() => {
      resolveDiscretionaryForYear.mockResolvedValue(
        new Map([
          [String(pendingUlb), { currentFormStatus: 5 }],
          [String(approvedUlb), { currentFormStatus: 7 }],
          [String(rejectedStarted), { currentFormStatus: 6 }],
          [String(rejectedNotStarted), { currentFormStatus: 6 }],
          [String(outOfScope), { currentFormStatus: 5 }],
        ]),
      );
      const baseFind = ulbModel.find.getMockImplementation() as (filter: Filter) => unknown;
      // The in-scope check of the requests' ULBs drops the out-of-scope one.
      ulbModel.find.mockImplementation((filter: Filter) => {
        const and = (filter['$and'] as Filter[] | undefined) ?? [];
        if (and.some((part) => '_id' in part)) {
          return chain([
            { _id: pendingUlb },
            { _id: approvedUlb },
            { _id: rejectedStarted },
            { _id: rejectedNotStarted },
          ]);
        }
        return baseFind(filter);
      });
      // Real statuses: the pending one is at 8, the started rejected one at 2, the others have no document.
      formModel.find.mockReturnValue(
        chain([
          { ulb: pendingUlb, currentFormStatus: 8 },
          { ulb: rejectedStarted, currentFormStatus: 2 },
        ]),
      );
    });

    it('moves the shown exemptions out of their real-status tiles, and a rejected one only while Not Started', async () => {
      ulbModel.countDocuments.mockReturnValue(chain(10));
      formModel.aggregate.mockReturnValue(
        chain([
          { _id: 8, count: 3 },
          { _id: 2, count: 1 },
        ]),
      );

      const { counts, exemptionCounts, total } = await service.list(query());

      expect(exemptionCounts).toEqual({ PENDING: 1, APPROVED: 1, REJECTED: 1 });
      expect(counts[8]).toBe(2);
      expect(counts[2]).toBe(1);
      expect(counts[FORM_STATUS.NOT_STARTED]).toBe(4);
      expect(total).toBe(10);
    });

    it('filters on an exemption status from the ULBs, with the overlay set before the filter', async () => {
      formModel.aggregate.mockReturnValue(chain([]));

      const result = await service.list(
        query({ status: [FORM_STATUS.EXEMPTED_ACKNOWLEDGED], exemptionStatus: ['PENDING', 'APPROVED'] }),
      );

      const pipeline = firstArg<Record<string, unknown>[]>(ulbModel.aggregate);
      const setIndex = pipeline.findIndex((stage) => '$set' in stage && 'exemptionStatus' in (stage.$set as Filter));
      const filterIndex = pipeline.findIndex((stage) => '$match' in stage && '$or' in (stage.$match as Filter));
      expect(setIndex).toBeGreaterThan(-1);
      expect(filterIndex).toBeGreaterThan(setIndex);
      expect(pipeline[filterIndex].$match).toEqual({
        $or: [
          { exemptionStatus: null, formStatus: { $in: [FORM_STATUS.EXEMPTED_ACKNOWLEDGED] } },
          { exemptionStatus: { $in: ['PENDING', 'APPROVED'] } },
        ],
      });
      // Exempted (12) has none here, so the total is the two shown exemptions.
      expect(result.total).toBe(2);
    });

    it('leaves the pending and approved ULBs out when paging the documents first', async () => {
      formModel.find
        .mockReturnValueOnce(chain([])) // the page
        .mockReturnValueOnce(chain([])); // the real statuses

      await service.list(query({ status: [8], sortField: 'lastUpdatedAt' }));

      const pageFilter = formModel.find.mock.calls
        .map(([filter]) => filter as Filter)
        .find((filter) => 'currentFormStatus' in filter)!;
      expect(pageFilter['$and']).toEqual([expect.anything(), { ulb: { $nin: [pendingUlb, approvedUlb] } }]);
    });
  });

  describe('scope', () => {
    it("restricts a picked State's documents to that State's ULBs, never the form's own state", async () => {
      const [ulbA, ulbB] = [oid(), oid()];
      ulbFinds.matched = [{ _id: ulbA }, { _id: ulbB }];

      await service.list(query({ stateId: stateOid, status: [8], sortField: 'lastUpdatedAt' }));

      const inScope = {
        isActive: true,
        ulbType: { $nin: [cantonmentType] },
        state: { $eq: stateOid, $nin: [utState] },
      };
      expect(findCall((f) => 'isActive' in f && !('$and' in f))?.[0]).toEqual(inScope);
      // Forms saved before `state` existed have none: matching by ULB counts them under their State anyway.
      expect(firstArg<{ $match: unknown }[]>(formModel.aggregate)[0].$match).toEqual({
        year: yearOid,
        isExemptionStub: { $ne: true },
        ulb: { $in: [ulbA, ulbB] },
      });
      expect(ulbModel.countDocuments).toHaveBeenCalledWith(inScope);
    });

    it("drops inactive, ineligible and UT ULBs' documents with $nin across all States", async () => {
      const [inactive, cantonment, utUlb] = [oid(), oid(), oid()];
      ulbFinds.excluded = [{ _id: inactive }, { _id: cantonment }, { _id: utUlb }];

      await service.list(query({ status: [8], sortField: 'lastUpdatedAt' }));

      expect(stateModel.find).toHaveBeenCalledWith({ isUT: true }, { _id: 1 });
      expect(findCall((f) => '$or' in f && !('isActive' in f))?.[0]).toEqual({
        $or: [{ isActive: { $ne: true } }, { ulbType: { $in: [cantonmentType] } }, { state: { $in: [utState] } }],
      });
      expect(firstArg<{ $match: unknown }[]>(formModel.aggregate)[0].$match).toEqual({
        year: yearOid,
        isExemptionStub: { $ne: true },
        ulb: { $nin: [inactive, cantonment, utUlb] },
      });
      // UT ULBs are outside the XVI-FC grants, like Cantonment Boards: not counted as Not Started either.
      expect(ulbModel.countDocuments).toHaveBeenCalledWith({
        isActive: true,
        ulbType: { $nin: [cantonmentType] },
        state: { $nin: [utState] },
      });
    });

    it('keeps the plain State filter when no State is a UT', async () => {
      stateModel.find.mockReturnValue(chain([]));

      await service.list(query({ stateId: stateOid }));
      await service.list(query());

      expect(ulbModel.countDocuments).toHaveBeenCalledWith({
        isActive: true,
        ulbType: { $nin: [cantonmentType] },
        state: stateOid,
      });
      expect(ulbModel.countDocuments).toHaveBeenCalledWith({ isActive: true, ulbType: { $nin: [cantonmentType] } });
    });

    it('uses the matched ULB ids with a search, and keeps the search when finding exempt candidates', async () => {
      const match = oid();
      ulbFinds.matched = [{ _id: match }];

      await service.list(query({ search: ' khow ', status: [8], sortField: 'lastUpdatedAt' }));

      expect(firstArg<unknown>(formModel.find)).toMatchObject({ ulb: { $in: [match] } });
      const [candidateFilter] = findCall((f) => '$and' in f)!;
      const [scope, exemptable] = candidateFilter['$and'] as Filter[];
      expect(scope['$or']).toEqual([
        { name: /khow/i },
        { code: /khow/i },
        { censusCode: /khow/i },
        { sbCode: /khow/i },
      ]);
      expect(exemptable).toEqual({
        $or: [{ startYear: { $ne: null } }, { 'yearAccess.2026-27.disabledFormIds': 32 }],
      });
    });

    it("limits an ADC user to its own ADC's ULBs, counting documents only for those ULBs", async () => {
      const adc = oid();
      const owned = oid();
      ulbFinds.matched = [{ _id: owned }];

      await service.list(query({ stateId: stateOid, adcId: adc, status: [8], sortField: 'lastUpdatedAt' }));

      expect(firstArg<Filter>(ulbModel.countDocuments)).toMatchObject({
        state: { $eq: stateOid, $nin: [utState] },
        adc,
      });
      // The ADC's ULBs are few, so documents are matched by `$in`, never the State-wide `$nin`.
      expect(firstArg<unknown>(formModel.find)).toMatchObject({ ulb: { $in: [owned] } });
      expect(firstArg<unknown>(formModel.find)).not.toHaveProperty('state');
    });

    it('searches census / SB codes too, escaping regex characters with the shared helper', async () => {
      await service.list(query({ search: '8015(23)+', status: [8], sortField: 'lastUpdatedAt' }));

      const [scope] = findCall((f) => '$and' in f)![0]['$and'] as Filter[];
      const census = (scope['$or'] as Filter[]).find((c) => 'censusCode' in c)!['censusCode'] as RegExp;
      expect(census.source).toBe('8015\\(23\\)\\+');
      expect(census.test('801523')).toBe(false);
      expect(census.test('8015(23)+')).toBe(true);
    });

    it('treats a "match everything" search as plain text', async () => {
      await service.list(query({ search: '.*', status: [8], sortField: 'lastUpdatedAt' }));

      const [scope] = findCall((f) => '$and' in f)![0]['$and'] as Filter[];
      const name = (scope['$or'] as Filter[]).find((c) => 'name' in c)!['name'] as RegExp;
      expect(name.source).toBe('\\.\\*');
      expect(name.test('Agartala')).toBe(false);
      expect(name.test('a.*b')).toBe(true);
    });

    it('skips the exemption lookup when the design year is missing', async () => {
      yearModel.findById.mockReturnValue(chain(null));

      await service.list(query());

      expect(findCall((f) => '$and' in f)).toBeUndefined();
      expect(resolveBulk).not.toHaveBeenCalled();
      expect(formModel.distinct).not.toHaveBeenCalled();
    });
  });

  it('labels each row with the configured label first', async () => {
    ulbModel.aggregate.mockReturnValue(
      chain([{ ulbId: oid(), formStatus: FORM_STATUS.RETURNED_BY_STATE, lastUpdatedAt: null, slbFormId: oid() }]),
    );

    const { rows, statusLabels } = await service.list(query());

    expect(rows[0].formStatusLabel).toBe('Returned');
    expect(statusLabels).toEqual({ [FORM_STATUS.RETURNED_BY_STATE]: 'Returned' });
  });

  describe("listForStatuses (the admin's State-wide preview)", () => {
    it("reads one State's documents at the given statuses within the list's scope, named, coded and sorted A-Z", async () => {
      const [ulbA, ulbB] = [oid(), oid()];
      const [formA, formB] = [oid(), oid()];
      // censusCode || sbCode, as on the rows: an empty census code falls back to the SB code.
      ulbFinds.matched = [
        { _id: ulbA, name: 'Udaipur', censusCode: '', sbCode: 'SB1' },
        { _id: ulbB, name: 'Agartala', censusCode: '800001', sbCode: 'SB2' },
      ];
      // Neither form has its own `state` (saved before the field): matching by ULB still finds them.
      formModel.find.mockReturnValue(
        chain([
          { _id: formA, ulb: ulbA, year: yearOid, currentFormStatus: 8 },
          { _id: formB, ulb: ulbB, year: yearOid, currentFormStatus: 8 },
        ]),
      );

      const matches = await service.listForStatuses({
        designYearId: yearOid.toString(),
        stateId: stateOid,
        statuses: [8],
      });

      // The same ULB scope as the tiles: active, eligible ULB type, in this State and never a UT (a UT matches none).
      expect(findCall((f) => 'isActive' in f)?.[0]).toEqual({
        isActive: true,
        ulbType: { $nin: [cantonmentType] },
        state: { $eq: stateOid, $nin: [utState] },
      });
      expect(firstArg<Filter>(formModel.find)).toEqual({
        year: yearOid,
        isExemptionStub: { $ne: true },
        isDeleted: { $ne: true },
        ulb: { $in: [ulbA, ulbB] },
        currentFormStatus: { $in: [8] },
      });
      expect(findCall((f) => 'isActive' in f)?.[1]).toEqual({ name: 1, censusCode: 1, sbCode: 1 });
      expect(matches).toEqual([
        {
          formId: formB,
          ulbId: ulbB,
          ulbName: 'Agartala',
          censusCode: '800001',
          stateId: stateOid,
          yearId: yearOid,
          status: 8,
        },
        {
          formId: formA,
          ulbId: ulbA,
          ulbName: 'Udaipur',
          censusCode: 'SB1',
          stateId: stateOid,
          yearId: yearOid,
          status: 8,
        },
      ]);
    });

    it("gives each form its own State for the claim-letter lock check, as the return does, else the ULB's", async () => {
      const [moved, plain] = [oid(), oid()];
      const formerState = oid();
      ulbFinds.matched = [
        { _id: moved, name: 'Agartala' },
        { _id: plain, name: 'Udaipur' },
      ];
      // The ULB now sits in the queried State, but its form was saved under the State it moved from.
      formModel.find.mockReturnValue(
        chain([
          { _id: oid(), ulb: moved, state: formerState, year: yearOid, currentFormStatus: 8 },
          { _id: oid(), ulb: plain, year: yearOid, currentFormStatus: 8 },
        ]),
      );

      const matches = await service.listForStatuses({
        designYearId: yearOid.toString(),
        stateId: stateOid,
        statuses: [8],
      });

      expect((formModel.find.mock.calls[0] as [Filter, Filter])[1]).toEqual({
        ulb: 1,
        state: 1,
        year: 1,
        currentFormStatus: 1,
      });
      expect(matches.map((m) => [m.ulbName, m.stateId])).toEqual([
        ['Agartala', formerState],
        ['Udaipur', stateOid],
      ]);
    });

    it('reads no forms when the State has no ULB in scope', async () => {
      const matches = await service.listForStatuses({
        designYearId: yearOid.toString(),
        stateId: stateOid,
        statuses: [8],
      });

      expect(matches).toEqual([]);
      expect(formModel.find).not.toHaveBeenCalled();
    });
  });
});
