import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { ClaimLetterCriterionDetail } from 'src/module/xvi-fc/state/claim-letter/services/eligibility/claim-letter-eligibility.service';
import type {
  FormEligibilityEvidence,
  RowEligibilityEvidence,
  UlbEligibilityBucket,
} from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import { parseCellFilters } from './mohua-ulb-eligibility.helpers';
import { MohuaUlbEligibilityService } from './mohua-ulb-eligibility.service';
import type { MohuaUlbEligibilityBuild } from './mohua-claim-letters.types';
import { istDay, toIsoDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';

const STATE = new Types.ObjectId().toString();
const YEAR = new Types.ObjectId().toString();
const CACHE_KEY = `mohuaUlbEligibility:v8:test:${STATE}:${YEAR}:1:${toIsoDay(istDay())}`;
const LETTER_1 = new Types.ObjectId();
const LETTER_3 = new Types.ObjectId();

const [U1, U2, U3, U4] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(24));

const ULBS = [
  { ulbId: U1, name: 'Agra (East)', censusCode: '802001', sbCode: null },
  { ulbId: U2, name: 'Etah', censusCode: '802010', sbCode: 'SB10' },
  { ulbId: U3, name: 'Hapur', censusCode: '802020', sbCode: null },
  // Mau has no census code, so its SB code is the one shown and searched.
  { ulbId: U4, name: 'Mau', censusCode: null, sbCode: 'SB33' },
];

/** Agra and Hapur filed audited accounts, Etah has it in progress, Mau has no document. */
const AUDITED_EVIDENCE: Record<string, [UlbEligibilityBucket, number | null]> = {
  [U1]: ['ELIGIBLE', FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA],
  [U2]: ['INELIGIBLE', FORM_STATUS.IN_PROGRESS],
  [U3]: ['ELIGIBLE', FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA],
  [U4]: ['INELIGIBLE', null],
};

function formEvidence(entries: Record<string, [UlbEligibilityBucket, number | null]>) {
  return new Map<string, FormEligibilityEvidence>(
    Object.entries(entries).map(([ulbId, [bucket, status]]) => [
      ulbId,
      {
        bucket,
        formDocumentId: status === null ? null : `doc-${ulbId}`,
        statusAtEvaluation: status as never,
        exemptionId: null,
        exemptionStatus: null,
        exemptionKind: null,
      },
    ]),
  );
}

function criterion(overrides: Partial<ClaimLetterCriterionDetail>): ClaimLetterCriterionDetail {
  return {
    formId: 30,
    type: 'AUDITED',
    label: 'Audited accounts',
    letterColumnLabel: 'Audited',
    displayOrder: 1,
    formJsonId: 'fj',
    ruleVersion: 1,
    ownerLevel: 'ULB',
    evaluationLevel: 'FORM',
    acceptedFormStatuses: [FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA],
    buckets: new Map(),
    rowEvidence: new Map(),
    formEvidence: new Map(),
    discretionaryExemptions: new Map(),
    ...overrides,
  };
}

function criteria(audited = AUDITED_EVIDENCE): ClaimLetterCriterionDetail[] {
  const elected = new Map<string, RowEligibilityEvidence>(
    ULBS.map((u) => [
      u.ulbId,
      {
        bucket: 'ELIGIBLE',
        rowDocumentId: `row-${u.ulbId}`,
        rowStatusAtEvaluation: null,
        datasetVersion: 1,
        rowValue: 'Elected',
        rowAccepted: true,
        exemptionId: null,
        exemptionStatus: null,
        exemptionKind: null,
      },
    ]),
  );
  return [
    criterion({
      buckets: new Map(Object.entries(audited).map(([id, [bucket]]) => [id, bucket])),
      formEvidence: formEvidence(audited),
    }),
    criterion({
      formId: 23,
      type: 'ELECTED_BODY',
      label: 'Elected body',
      letterColumnLabel: 'Elected body',
      ownerLevel: 'STATE',
      evaluationLevel: 'FORM_AND_ROW',
      buckets: new Map(ULBS.map((u) => [u.ulbId, 'ELIGIBLE' as const])),
      rowEvidence: elected,
    }),
  ];
}

const chain = <T>(value: T) => {
  const q = { select: () => q, lean: () => q, exec: () => Promise.resolve(value) };
  return q;
};

describe('MohuaUlbEligibilityService', () => {
  let redisStore: Map<string, string>;
  let redis: { get: jest.Mock; set: jest.Mock; del: jest.Mock; incr: jest.Mock; expire: jest.Mock };
  let eligibility: {
    evaluateStateLevelGate: jest.Mock;
    resolveDevolutionAllocations: jest.Mock;
    resolveUlbLevelEligibility: jest.Mock;
  };
  let lockModel: { find: jest.Mock };
  let batchModel: { find: jest.Mock };
  let expectedUlbs: { resolve: jest.Mock };
  let unspentAmounts: Map<string, number>;
  let exemptionRequests: { resolve: jest.Mock };
  let autoExemptions: { resolve: jest.Mock };
  let service: MohuaUlbEligibilityService;

  beforeEach(() => {
    unspentAmounts = new Map();
    exemptionRequests = { resolve: jest.fn().mockResolvedValue(new Map()) };
    autoExemptions = { resolve: jest.fn().mockResolvedValue(new Map()) };
    redisStore = new Map();
    redis = {
      get: jest.fn((key: string) => Promise.resolve(redisStore.get(key) ?? null)),
      set: jest.fn((key: string, value: string) => {
        redisStore.set(key, value);
        return Promise.resolve('OK');
      }),
      del: jest.fn((key: string) => {
        redisStore.delete(key);
        return Promise.resolve();
      }),
      incr: jest.fn((key: string) => {
        const next = Number(redisStore.get(key) ?? 0) + 1;
        redisStore.set(key, String(next));
        return Promise.resolve(next);
      }),
      expire: jest.fn().mockResolvedValue(undefined),
    };
    eligibility = {
      evaluateStateLevelGate: jest.fn().mockResolvedValue({ passed: true, sources: [] }),
      // Hapur has no allocation.
      resolveDevolutionAllocations: jest.fn().mockResolvedValue(
        new Map([
          [U1, { allocatedAmount: 2_000_000 }],
          [U2, { allocatedAmount: 1_000_000 }],
          [U4, { allocatedAmount: 600_000 }],
        ]),
      ),
      resolveUlbLevelEligibility: jest.fn().mockResolvedValue({ perCriterion: criteria() }),
    };
    // Agra is in Batch 1 under SO review; Hapur in a Batch 3 draft.
    lockModel = {
      find: jest.fn().mockReturnValue(
        chain([
          { ulbId: new Types.ObjectId(U1), claimLetter: LETTER_1 },
          { ulbId: new Types.ObjectId(U3), claimLetter: LETTER_3 },
        ]),
      ),
    };
    batchModel = {
      find: jest.fn().mockReturnValue(
        chain([
          { _id: LETTER_1, batchNumber: 1, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO },
          { _id: LETTER_3, batchNumber: 3, currentFormStatus: FORM_STATUS.IN_PROGRESS },
        ]),
      ),
    };
    expectedUlbs = { resolve: jest.fn().mockResolvedValue(ULBS) };
    service = new MohuaUlbEligibilityService(
      { findById: () => chain({ name: 'Uttar Pradesh' }) } as never,
      { findById: () => chain({ year: '2026-27' }) } as never,
      batchModel as never,
      lockModel as never,
      eligibility as never,
      expectedUlbs as never,
      { resolveUnspentAmounts: jest.fn(() => Promise.resolve(unspentAmounts)) } as never,
      redis as never,
      { get: () => 'test' } as never,
      exemptionRequests as never,
      autoExemptions as never,
    );
  });

  const get = (query = {}) => service.getUlbEligibility(STATE, YEAR, 1, query);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  /** Holds the next build's condition check until `release` is called. */
  const holdNextBuild = () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    eligibility.resolveUlbLevelEligibility.mockImplementationOnce(async () => {
      await held;
      return { perCriterion: criteria() };
    });
    return () => release();
  };

  it('refuses an installment other than 1', async () => {
    await expect(service.getUlbEligibility(STATE, YEAR, 2, {})).rejects.toThrow(NotFoundException);
  });

  it('builds on a cache miss, stores it for 15 minutes, and reads the cache next time', async () => {
    await get();
    expect(redis.set).toHaveBeenCalledWith(CACHE_KEY, expect.any(String), 900);
    await get();
    expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(1);
  });

  it('clears the cached check, so the next request builds it again', async () => {
    await get();
    service.clearCache(STATE, YEAR);
    await flush();
    expect(redisStore.has(CACHE_KEY)).toBe(false);
    expect(redisStore.get(`${CACHE_KEY}:gen`)).toBe('1');
    await get();
    expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(2);
  });

  it('does not cache a build that was already running when the check was cleared', async () => {
    const release = holdNextBuild();
    const running = get();
    await flush(); // the build has started and waits on the old data
    // As request-exemption clears it: through Redis only, so the same holds for a build on another instance.
    redis.incr(`${CACHE_KEY}:gen`);
    release();
    expect((await running).items).toHaveLength(4);
    expect(redisStore.has(CACHE_KEY)).toBe(false);

    await get();
    expect(redisStore.has(CACHE_KEY)).toBe(true);
  });

  it('drops what it wrote when a clear lands between its generation check and the write', async () => {
    redis.set.mockImplementationOnce((key: string, value: string) => {
      service.clearCache(STATE, YEAR); // the clear's incr and del reach Redis just before this write
      redisStore.set(key, value);
      return Promise.resolve('OK');
    });
    expect((await get()).items).toHaveLength(4);
    await flush();
    expect(redisStore.has(CACHE_KEY)).toBe(false);
    expect(redisStore.get(`${CACHE_KEY}:gen`)).toBe('1');
  });

  // A failed read can't tell "never cleared" from "just cleared", so it counts as a change: reads 1-3 are the one at
  // the start, the check before the write and the check after it.
  it.each([
    [1, 'at the start', false],
    [2, 'before the write', false],
    [3, 'after the write', true],
  ])('caches nothing when the generation read %i (%s) fails', async (failing, _when, written) => {
    let reads = 0;
    redis.get.mockImplementation((key: string) => {
      if (key === `${CACHE_KEY}:gen` && ++reads === failing) return Promise.reject(new Error('Redis down'));
      return Promise.resolve(redisStore.get(key) ?? null);
    });

    expect((await get()).items).toHaveLength(4);
    await flush();

    expect(redis.set).toHaveBeenCalledTimes(written ? 1 : 0);
    expect(redisStore.has(CACHE_KEY)).toBe(false);
  });

  it('does not join a running build when its own generation read fails', async () => {
    const release = holdNextBuild();
    const running = get(); // never cleared: generation null
    await flush();
    redis.get.mockImplementation((key: string) =>
      key === `${CACHE_KEY}:gen` ? Promise.reject(new Error('Redis down')) : Promise.resolve(null),
    );
    const unknown = get(); // may come after a clear: must not get the older build's rows
    await flush();

    expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(2);
    release();
    await Promise.all([running, unknown]);
  });

  it('starts a new build for a request made after a clear, rather than joining the older one', async () => {
    const release = holdNextBuild();
    const running = get();
    await flush();
    service.clearCache(STATE, YEAR);
    await flush();
    const after = get();
    await flush();
    expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(2);
    release();
    await Promise.all([running, after]);
    expect(redisStore.has(CACHE_KEY)).toBe(true);
  });

  it('stamps asOn when the build starts, not when its queries finish', async () => {
    const start = Date.parse('2026-12-02T10:00:00.000Z');
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'], now: start });
    eligibility.resolveUlbLevelEligibility.mockImplementationOnce(() => {
      jest.setSystemTime(start + 30_000);
      return Promise.resolve({ perCriterion: criteria() });
    });
    try {
      expect((await get()).asOn).toBe(new Date(start).toISOString());
    } finally {
      jest.useRealTimers();
    }
  });

  it('caches under the key a clear deletes, whatever the case of the ids in the URL', async () => {
    await service.getUlbEligibility(STATE.toUpperCase(), YEAR.toUpperCase(), 1, {});
    expect(redisStore.has(CACHE_KEY)).toBe(true);
  });

  it('ignores a refresh within a minute of the last check', async () => {
    await get();
    await get({ refresh: true });
    expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(1);
  });

  it('rebuilds on refresh once the cached check is over a minute old', async () => {
    await get();
    const [key, value] = [...redisStore][0];
    const stale = {
      ...(JSON.parse(value) as MohuaUlbEligibilityBuild),
      asOn: new Date(Date.now() - 61_000).toISOString(),
    };
    redisStore.set(key, JSON.stringify(stale));
    await get({ refresh: true });
    expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(2);
  });

  it('still answers when Redis cannot be read or written', async () => {
    redis.get.mockRejectedValue(new Error('Redis down'));
    redis.set.mockRejectedValue(new Error('Redis down'));
    expect((await get()).items).toHaveLength(4);
  });

  it('reads the holding letters live on every request', async () => {
    await get();
    await get();
    expect(lockModel.find).toHaveBeenCalledTimes(2);
  });

  it('reads only finished letters that still hold ULBs, not one still being built', async () => {
    await get();
    expect(batchModel.find).toHaveBeenCalledWith(
      expect.objectContaining({
        currentFormStatus: { $in: [2, 15, 5, 7] },
        isAbandoned: false,
        assemblyStatus: 'READY',
      }),
    );
  });

  it('shows a ULB in no letter when its letter was returned between the two reads', async () => {
    // The lock query still saw Agra's lock; the letter query no longer finds its letter.
    batchModel.find.mockReturnValue(
      chain([{ _id: LETTER_3, batchNumber: 3, currentFormStatus: FORM_STATUS.IN_PROGRESS }]),
    );
    const result = await get();
    expect(result.items.find((r) => r.ulbId === U1)?.batch).toBeNull();
    expect(result.counts).toMatchObject({ inLetter: 1, notInLetter: 3 });
  });

  it('lists eligible ULBs first, then ineligible ones, each A to Z', async () => {
    // Agra now fails audited accounts and Mau passes it, so Mau (eligible) comes before Agra.
    eligibility.resolveUlbLevelEligibility.mockResolvedValue({
      perCriterion: criteria({
        ...AUDITED_EVIDENCE,
        [U1]: ['INELIGIBLE', FORM_STATUS.IN_PROGRESS],
        [U4]: ['ELIGIBLE', FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA],
      }),
    });
    const items = (await get()).items;
    expect(items.map((i) => [i.slNo, i.name, i.eligible])).toEqual([
      [1, 'Mau', true],
      [2, 'Agra (East)', false],
      [3, 'Etah', false],
      [4, 'Hapur', false],
    ]);
  });

  it('lists every ULB with the letter columns, status cells and batches', async () => {
    const result = await get();
    expect(result.stateName).toBe('Uttar Pradesh');
    expect(result.columns.map((c) => c.key)).toEqual(['AUDITED', 'ELECTED_BODY']);
    expect(result.items.map((i) => [i.name, i.cells, i.eligible])).toEqual([
      ['Agra (East)', ['Yes', 'Elected'], true],
      ['Etah', ['In Progress', 'Elected'], false],
      ['Hapur', ['Yes', 'Elected'], false],
      ['Mau', ['Not Started', 'Elected'], false],
    ]);
    expect(result.items[0].batch).toMatchObject({ batchNumber: 1, linkable: true });
    expect(result.items[2].batch).toMatchObject({ batchNumber: 3, statusLabel: 'Draft', linkable: false });
    expect(result.items[1].batch).toBeNull();
  });

  it.each([
    FORM_STATUS.RETURNED_BY_STATE,
    FORM_STATUS.RETURNED_BY_MOHUA,
    FORM_STATUS.RETURNED_BY_PMU,
    FORM_STATUS.RETURNED_BY_SO,
  ])('shows a form returned with status %i as just "Returned", whoever sent it back', async (status) => {
    eligibility.resolveUlbLevelEligibility.mockResolvedValue({
      perCriterion: criteria({ ...AUDITED_EVIDENCE, [U4]: ['INELIGIBLE', status] }),
    });
    expect((await get()).items.find((i) => i.name === 'Mau')?.cells).toEqual(['Returned', 'Elected']);
  });

  it("uses the letter's column header without the unit the letter prints", async () => {
    eligibility.resolveUlbLevelEligibility.mockResolvedValue({
      perCriterion: [
        criterion({
          type: 'FC_UNSPENT_STATE',
          letterColumnLabel: '14th FC unspent balance',
          evaluationLevel: 'FORM_AND_ROW',
        }),
      ],
    });
    expect((await get()).columns).toEqual([
      { key: 'FC_UNSPENT_STATE', label: 'Audited accounts', header: '14th FC unspent balance', kind: 'amount' },
    ]);
  });

  it('sends the 14th FC unspent amount as Rupees, with only its exemption note as text', async () => {
    unspentAmounts = new Map([[U1, 1_212_000]]);
    eligibility.resolveUlbLevelEligibility.mockResolvedValue({
      perCriterion: [
        criterion({
          type: 'FC_UNSPENT_STATE',
          evaluationLevel: 'FORM_AND_ROW',
          discretionaryExemptions: new Map([[U2, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA]]),
        }),
      ],
    });
    const items = (await get()).items;
    expect(items.map((i) => [i.name, i.amounts, i.cells])).toEqual([
      ['Agra (East)', [1_212_000], ['']],
      ['Mau', [0], ['']],
      // Etah's approved exemption puts it in the Exemption bucket, listed after the eligible ULBs.
      ['Etah', [0], ['Exempted']],
      // Hapur has no allocation, so it is ineligible and listed last.
      ['Hapur', [0], ['']],
    ]);
  });

  describe('exemption bucket', () => {
    // Etah's audited accounts are exempt while its request is under review; Mau's request was returned.
    function withExemptions(): ClaimLetterCriterionDetail[] {
      const [audited, elected] = criteria({ ...AUDITED_EVIDENCE, [U2]: ['EXEMPTED', FORM_STATUS.IN_PROGRESS] });
      audited.discretionaryExemptions = new Map([
        [U2, FORM_STATUS.UNDER_REVIEW_BY_MOHUA],
        [U4, FORM_STATUS.RETURNED_BY_MOHUA],
      ]);
      return [audited, elected];
    }

    beforeEach(() => {
      eligibility.resolveUlbLevelEligibility.mockResolvedValue({ perCriterion: withExemptions() });
    });

    it('splits the toggle into buckets that add up, keeping the claimable counts for the summary', async () => {
      const { counts } = await get();
      expect(counts).toMatchObject({
        total: 4,
        eligible: 2, // Agra, and Etah through its requested exemption
        ineligible: 2,
        buckets: { eligible: 1, exemption: 2, ineligible: 1 },
        exemptionStatuses: [
          { status: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, count: 1 },
          { status: FORM_STATUS.RETURNED_BY_MOHUA, count: 1 },
        ],
      });
    });

    it('lists the buckets in the toggle order and tags a returned request in its cell', async () => {
      const items = (await get()).items;
      expect(items.map((i) => [i.name, i.exemptionStatuses, i.cells[0]])).toEqual([
        ['Agra (East)', [], 'Yes'],
        ['Etah', [FORM_STATUS.UNDER_REVIEW_BY_MOHUA], 'Exemption requested'],
        ['Mau', [FORM_STATUS.RETURNED_BY_MOHUA], 'Not Started (exemption returned)'],
        ['Hapur', [], 'Yes'],
      ]);
    });

    it("sends each cell's own request for this page's rows only, live and never cached", async () => {
      const [audited, elected] = withExemptions();
      elected.discretionaryExemptions = new Map([[U2, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA]]);
      eligibility.resolveUlbLevelEligibility.mockResolvedValue({ perCriterion: [audited, elected] });
      const request = (details: string) => ({ ground: 'g', details, document: { name: 'a.pdf', url: 'signed-link' } });
      exemptionRequests.resolve.mockResolvedValue(
        new Map([
          [`${U2}:30`, request('Etah accounts')],
          [`${U2}:23`, request('Etah election')],
        ]),
      );

      // Page 1 of 2 in the list order: Agra, then Etah (Mau's returned request is on page 2).
      const first = await get({ limit: 2 });
      expect(first.items.map((i) => [i.name, i.requests])).toEqual([
        ['Agra (East)', [null, null]],
        ['Etah', [request('Etah accounts'), request('Etah election')]],
      ]);
      // Asked with no date: this page shows the current request.
      expect(exemptionRequests.resolve).toHaveBeenLastCalledWith(YEAR, [
        { ulbId: U2, formId: 30 },
        { ulbId: U2, formId: 23 },
      ]);
      expect(redisStore.get(CACHE_KEY)).not.toContain('signed-link');

      // Page 2 comes from the cached check; a request gone from the database leaves plain text.
      const second = await get({ limit: 2, page: 2 });
      expect(exemptionRequests.resolve).toHaveBeenLastCalledWith(YEAR, [{ ulbId: U4, formId: 30 }]);
      expect(second.items.map((i) => [i.name, i.cells[0], i.requests])).toEqual([
        ['Mau', 'Not Started (exemption returned)', [null, null]],
        ['Hapur', 'Yes', [null, null]],
      ]);
      expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(1);
    });

    it('leaves out a request that is not requested, approved or returned', async () => {
      const [audited, elected] = withExemptions();
      audited.discretionaryExemptions.set(U1, FORM_STATUS.IN_PROGRESS);
      eligibility.resolveUlbLevelEligibility.mockResolvedValue({ perCriterion: [audited, elected] });
      expect((await get()).items.find((i) => i.ulbId === U1)?.exemptionStatuses).toEqual([]);
    });

    it('treats a returned request as history once the ULB passes that condition on its own data', async () => {
      // Agra's exemption was returned, then its audited accounts were approved.
      const [audited, elected] = withExemptions();
      audited.discretionaryExemptions.set(U1, FORM_STATUS.RETURNED_BY_MOHUA);
      eligibility.resolveUlbLevelEligibility.mockResolvedValue({ perCriterion: [audited, elected] });
      const result = await get();
      const agra = result.items.find((i) => i.ulbId === U1)!;
      expect([agra.exemptionStatuses, agra.cells[0], agra.eligible]).toEqual([[], 'Yes', true]);
      expect(result.counts.buckets).toEqual({ eligible: 1, exemption: 2, ineligible: 1 });
      expect((await get({ eligibility: 'ELIGIBLE' })).items.map((i) => i.name)).toEqual(['Agra (East)']);
    });

    it.each([
      [{ eligibility: 'ELIGIBLE' }, ['Agra (East)']],
      [{ eligibility: 'EXEMPTION' }, ['Etah', 'Mau']],
      [{ eligibility: 'INELIGIBLE' }, ['Hapur']],
      [{ eligibility: 'EXEMPTION', exemptionStatus: FORM_STATUS.RETURNED_BY_MOHUA }, ['Mau']],
      [{ exemptionStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }, []],
    ])('filters by %o', async (query, names) => {
      expect((await get(query as never)).items.map((i) => i.name)).toEqual(names);
    });
  });

  describe('automatic exemptions (new ULBs)', () => {
    const AUTO = FORM_STATUS.EXEMPTED_ACKNOWLEDGED;

    /** Audited accounts: Agra is exempt by its stub, Etah by its own list with no document, and Mau has an old
     *  rejected request behind its stub. Hapur filed. Etah also has an Elected Body request with MoHUA. */
    beforeEach(() => {
      const [audited, elected] = criteria({
        ...AUDITED_EVIDENCE,
        [U1]: ['EXEMPTED', AUTO],
        [U2]: ['EXEMPTED', null],
        [U4]: ['EXEMPTED', AUTO],
      });
      audited.formEvidence.get(U1)!.exemptionKind = 'AUTO_NEW_ULB_STUB';
      audited.formEvidence.get(U2)!.exemptionKind = 'AUTO_NEW_ULB_NO_DOCUMENT';
      audited.formEvidence.get(U4)!.exemptionKind = 'AUTO_NEW_ULB_STUB';
      audited.discretionaryExemptions = new Map([[U4, FORM_STATUS.RETURNED_BY_MOHUA]]);
      elected.buckets.set(U2, 'EXEMPTED');
      elected.discretionaryExemptions = new Map([[U2, FORM_STATUS.UNDER_REVIEW_BY_MOHUA]]);
      // Agra also misses a condition, so it is exempt from one form but not claimable.
      elected.buckets.set(U1, 'INELIGIBLE');
      eligibility.resolveUlbLevelEligibility.mockResolvedValue({ perCriterion: [audited, elected] });
    });

    it('says "Newly Formed ULB" and lists each ULB in the Exemption bucket, claimable or not', async () => {
      const { items, counts } = await get();
      const rows = new Map(items.map((i) => [i.name, [i.cells[0], i.exemptionStatuses, i.eligible]]));
      expect(rows.get('Agra (East)')).toEqual(['Newly Formed ULB', [AUTO], false]);
      expect(rows.get('Etah')).toEqual(['Newly Formed ULB', [FORM_STATUS.UNDER_REVIEW_BY_MOHUA, AUTO], true]);
      expect(rows.get('Mau')).toEqual(['Newly Formed ULB', [AUTO], true]);
      expect(rows.get('Hapur')).toEqual(['Yes', [], false]);
      // Only Etah's Elected Body cell has a request behind it; an automatic exemption (or Mau's old one) has none.
      expect(exemptionRequests.resolve).toHaveBeenCalledWith(YEAR, [{ ulbId: U2, formId: 23 }]);

      const { buckets, total } = counts;
      expect(buckets).toEqual({ eligible: 0, exemption: 3, ineligible: 1 });
      expect(buckets.eligible + buckets.exemption + buckets.ineligible).toBe(total);
      expect(counts.exemptionStatuses).toEqual([
        { status: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, count: 1 },
        { status: AUTO, count: 3 },
      ]);
    });

    it("explains this page's automatic exemptions only, live and never cached", async () => {
      const why = {
        constitutedOn: null,
        gazetteNumber: '462',
        forms: ['Audited'],
        document: { name: 'a', url: 'signed' },
      };
      autoExemptions.resolve.mockResolvedValue(new Map([[U2, why]]));

      // Etah's Elected Body cell is a State's request, so only its Audited cell is automatic.
      const first = await get({ limit: 1, name: 'Etah' });
      expect(first.items[0]).toMatchObject({ autoExemptCells: [true, false], autoExemption: why });
      expect(autoExemptions.resolve).toHaveBeenLastCalledWith([{ ulbId: U2, formIds: [30] }]);
      expect(redisStore.get(CACHE_KEY)).not.toContain('signed');

      // From the cached check: a ULB that filed the form itself has none.
      const second = await get({ name: 'Hapur' });
      expect(second.items[0]).toMatchObject({ autoExemptCells: [false, false], autoExemption: null });
      expect(autoExemptions.resolve).toHaveBeenLastCalledWith([{ ulbId: U3, formIds: [] }]);
      expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(1);
    });

    it('leaves a form out while a live request covers it', async () => {
      // As production's Pakyong: Admin exempted both forms, and the State also asked for one of them.
      const [audited, elected] = criteria({ ...AUDITED_EVIDENCE, [U1]: ['EXEMPTED', AUTO] });
      Object.assign(audited.formEvidence.get(U1)!, { exemptionKind: 'DISCRETIONARY_ULB' });
      audited.discretionaryExemptions = new Map([[U1, FORM_STATUS.UNDER_REVIEW_BY_MOHUA]]);
      eligibility.resolveUlbLevelEligibility.mockResolvedValue({ perCriterion: [audited, elected] });

      const agra = (await get({ name: 'Agra' })).items[0];
      expect([agra.cells[0], agra.autoExemptCells]).toEqual(['Exemption requested', [false, false]]);
      expect(autoExemptions.resolve).toHaveBeenLastCalledWith([{ ulbId: U1, formIds: [] }]);
    });

    it.each([
      [{ eligibility: 'EXEMPTION', exemptionStatus: AUTO }, ['Agra (East)', 'Etah', 'Mau']],
      [{ eligibility: 'EXEMPTION', exemptionStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }, ['Etah']],
      [{ cell: ['AUDITED:Newly Formed ULB'] }, ['Agra (East)', 'Etah', 'Mau']],
    ])('filters by %o', async (query, names) => {
      expect((await get(query as never)).items.map((i) => i.name)).toEqual(names);
    });
  });

  it('marks a ULB with no allocation ineligible with NO_ALLOCATION and no amounts', async () => {
    const hapur = (await get()).items.find((i) => i.name === 'Hapur')!;
    expect(hapur.failedConditions).toEqual(['NO_ALLOCATION']);
    expect(hapur.tied).toBeNull();
  });

  it('counts an eligible ULB that no letter holds yet', async () => {
    lockModel.find.mockReturnValue(chain([]));
    expect((await get()).counts).toMatchObject({ inLetter: 0, eligibleNotInLetter: 1 });
  });

  it('counts the whole State before filters', async () => {
    const { counts } = await get({ eligibility: 'ELIGIBLE' });
    expect(counts).toMatchObject({
      total: 4,
      eligible: 1,
      ineligible: 3,
      inLetter: 2,
      notInLetter: 2,
      // Agra, the only eligible ULB, is in Batch 1.
      eligibleNotInLetter: 0,
    });
    expect(counts.batches).toEqual([
      { batchNumber: 1, count: 1 },
      { batchNumber: 3, count: 1 },
    ]);
  });

  it.each([
    [{ eligibility: 'INELIGIBLE' }, ['Etah', 'Hapur', 'Mau']],
    [{ batch: 'NONE' }, ['Etah', 'Mau']],
    [{ batch: '1' }, ['Agra (East)']],
    [{ letterStatus: FORM_STATUS.IN_PROGRESS }, ['Hapur']],
    [{ condition: 'AUDITED' }, ['Etah', 'Mau']],
    [{ condition: 'NO_ALLOCATION' }, ['Hapur']],
    [{ search: '802010' }, ['Etah']],
    [{ search: 'sb33' }, ['Mau']],
    // Etah's SB code is not shown (it has a census code), so it is not searched.
    [{ search: 'sb10' }, []],
  ])('filters by %o', async (query, names) => {
    expect((await get(query)).items.map((i) => i.name)).toEqual(names);
  });

  describe('column filters', () => {
    // Fixtures: Agra (East) 802001 [Yes, Elected] Batch 1; Etah 802010 [In Progress, Elected];
    // Hapur 802020 [Yes, Elected] Batch 3; Mau SB33 [Not Started, Elected].
    it.each([
      [{ name: 'ta' }, ['Etah']],
      [{ code: '8020' }, ['Agra (East)', 'Etah', 'Hapur']],
      // The code shown, so Mau (no census code) is found by its SB code and Etah's SB code is not searched.
      [{ code: 'sb3' }, ['Mau']],
      [{ code: 'sb10' }, []],
      [{ cell: ['AUDITED:Yes'] }, ['Agra (East)', 'Hapur']],
      [{ cell: ['AUDITED:In Progress'] }, ['Etah']],
      [{ cell: ['AUDITED:Yes', 'ELECTED_BODY:Elected'] }, ['Agra (East)', 'Hapur']],
      [{ cell: ['AUDITED:Yes'], name: 'hap' }, ['Hapur']],
      [{ cell: ['AUDITED:Yes'], batch: 'NONE' }, []],
      // A later filter on the same column wins; an unknown column or a value without a key is ignored.
      [{ cell: ['AUDITED:No', 'AUDITED:Yes'] }, ['Agra (East)', 'Hapur']],
      [{ cell: ['NOPE:Yes', 'Yes'] }, ['Agra (East)', 'Etah', 'Hapur', 'Mau']],
    ])('filters by %o', async (query, names) => {
      expect((await get(query as Record<string, unknown>)).items.map((i) => i.name)).toEqual(names);
    });

    it("lists each text column's values with their counts; with no filters, over the whole State", async () => {
      expect((await get()).columnOptions).toEqual([
        {
          key: 'AUDITED',
          values: [
            { value: 'Yes', count: 2 },
            { value: 'In Progress', count: 1 },
            { value: 'Not Started', count: 1 },
          ],
        },
        { key: 'ELECTED_BODY', values: [{ value: 'Elected', count: 4 }] },
      ]);
    });

    it("counts each column's choices like Excel: over the rows passing every other filter, not its own", async () => {
      const result = await get({ cell: ['AUDITED:Yes'] });

      // Audited's own filter is left out, so all its choices stay; Elected body counts only Agra and Hapur.
      expect(result.columnOptions).toEqual([
        {
          key: 'AUDITED',
          values: [
            { value: 'Yes', count: 2 },
            { value: 'In Progress', count: 1 },
            { value: 'Not Started', count: 1 },
          ],
        },
        { key: 'ELECTED_BODY', values: [{ value: 'Elected', count: 2 }] },
      ]);
    });

    it('counts the choices within the selected tab and text filters', async () => {
      expect((await get({ eligibility: 'ELIGIBLE' })).columnOptions[0].values).toEqual([{ value: 'Yes', count: 1 }]);
      expect((await get({ name: 'a' })).columnOptions[0].values).toEqual([
        { value: 'Yes', count: 2 },
        { value: 'In Progress', count: 1 },
        { value: 'Not Started', count: 1 },
      ]);
      expect((await get({ code: '80201' })).columnOptions[0].values).toEqual([{ value: 'In Progress', count: 1 }]);
    });

    it.each([
      // Agra is in Batch 1, Hapur in Batch 3; Etah and Mau are in no letter.
      [
        {},
        [
          { batchNumber: 1, count: 1 },
          { batchNumber: 3, count: 1 },
        ],
        2,
      ],
      // The batch filter is left out of its own choices.
      [
        { batch: '1' },
        [
          { batchNumber: 1, count: 1 },
          { batchNumber: 3, count: 1 },
        ],
        2,
      ],
      [{ eligibility: 'INELIGIBLE' }, [{ batchNumber: 3, count: 1 }], 2],
      [
        { cell: ['AUDITED:Yes'] },
        [
          { batchNumber: 1, count: 1 },
          { batchNumber: 3, count: 1 },
        ],
        0,
      ],
    ])('counts the Batch choices over the rows passing the other filters: %o', async (query, batches, notInLetter) => {
      const result = await get(query);
      expect(result.batchOptions).toEqual({ batches, notInLetter });
      // The tabs and the summary stay State-wide.
      expect(result.counts.batches).toEqual([
        { batchNumber: 1, count: 1 },
        { batchNumber: 3, count: 1 },
      ]);
    });

    it("ignores a filter on an amount column, whose figure isn't its cell text", () => {
      const columns = [
        { key: 'FC_UNSPENT', kind: 'amount' as const },
        { key: 'AUDITED', kind: 'value' as const },
      ];
      expect(parseCellFilters(['FC_UNSPENT:Nil', 'AUDITED:Yes'], columns)).toEqual([[1, 'Yes']]);
    });

    it('treats an empty census code as none, so the SB code is shown, filtered and sorted', async () => {
      expectedUlbs.resolve.mockResolvedValue(ULBS.map((u) => (u.ulbId === U4 ? { ...u, censusCode: '' } : u)));

      expect((await get({ code: 'sb33' })).items.map((i) => i.name)).toEqual(['Mau']);
      expect((await get({ sortBy: 'code', sortOrder: 'desc' })).items[0].name).toBe('Mau');
    });

    it('offers one "Returned" choice for every return, which finds them all', async () => {
      eligibility.resolveUlbLevelEligibility.mockResolvedValue({
        perCriterion: criteria({
          ...AUDITED_EVIDENCE,
          [U2]: ['INELIGIBLE', FORM_STATUS.RETURNED_BY_STATE],
          [U4]: ['INELIGIBLE', FORM_STATUS.RETURNED_BY_SO],
        }),
      });
      const result = await get({ cell: ['AUDITED:Returned'] });

      expect(result.columnOptions[0].values).toEqual([
        { value: 'Returned', count: 2 },
        { value: 'Yes', count: 2 },
      ]);
      expect(result.items.map((i) => i.name)).toEqual(['Etah', 'Mau']);
    });
  });

  describe('sorting', () => {
    it.each([
      ['name', 'asc', ['Agra (East)', 'Etah', 'Hapur', 'Mau']],
      ['name', 'desc', ['Mau', 'Hapur', 'Etah', 'Agra (East)']],
      // Digits before letters, numerically: 802001 ... then SB33.
      ['code', 'asc', ['Agra (East)', 'Etah', 'Hapur', 'Mau']],
      ['code', 'desc', ['Mau', 'Hapur', 'Etah', 'Agra (East)']],
      // No batch goes last either way, in the build's order.
      ['batch', 'asc', ['Agra (East)', 'Hapur', 'Etah', 'Mau']],
      ['batch', 'desc', ['Hapur', 'Agra (East)', 'Etah', 'Mau']],
      // Hapur has no allocation, so it is last either way.
      ['tied', 'asc', ['Mau', 'Etah', 'Agra (East)', 'Hapur']],
      ['untied', 'desc', ['Agra (East)', 'Etah', 'Mau', 'Hapur']],
    ])('sorts by %s %s', async (sortBy, sortOrder, names) => {
      expect((await get({ sortBy, sortOrder })).items.map((i) => i.name)).toEqual(names);
    });

    it('sorts ascending when no order is given', async () => {
      expect((await get({ sortBy: 'name' })).items.map((i) => i.name)).toEqual(['Agra (East)', 'Etah', 'Hapur', 'Mau']);
      expect((await get({ sortBy: 'tied' })).items.map((i) => i.name)).toEqual(['Mau', 'Etah', 'Agra (East)', 'Hapur']);
    });

    it('sorts before paging, so each page and its numbers follow the order', async () => {
      const result = await get({ sortBy: 'tied', sortOrder: 'desc', limit: 2, page: 2 });

      expect(result.items.map((i) => [i.slNo, i.name])).toEqual([
        [3, 'Mau'],
        [4, 'Hapur'],
      ]);
    });

    it('sorts only the filtered rows', async () => {
      expect(
        (await get({ cell: ['AUDITED:Yes'], sortBy: 'name', sortOrder: 'desc' })).items.map((i) => i.name),
      ).toEqual(['Hapur', 'Agra (East)']);
    });
  });

  it('escapes regex characters in the search', async () => {
    expect((await get({ search: '(east' })).items.map((i) => i.name)).toEqual(['Agra (East)']);
    expect((await get({ search: 'a.b(' })).items).toEqual([]);
  });

  it('totals tied and untied over every filtered row, across pages', async () => {
    const result = await get({ eligibility: 'INELIGIBLE', limit: 1 });
    expect(result.items).toHaveLength(1);
    expect(result.totals).toEqual({ tied: 800_000, untied: 800_000 });
  });

  it('clamps the page and numbers rows across pages', async () => {
    const result = await get({ page: 99, limit: 3 });
    expect(result.pagination).toEqual({ page: 2, limit: 3, total: 4, totalPages: 2 });
    expect(result.items.map((i) => i.slNo)).toEqual([4]);
  });

  it('names the failing State conditions', async () => {
    eligibility.evaluateStateLevelGate.mockResolvedValue({
      passed: false,
      sources: [
        {
          result: 'FAILED',
          displayLabel: 'SFC Status',
          formType: 'SFC',
          statusAtEvaluation: FORM_STATUS.RETURNED_BY_PMU,
        },
        { result: 'PASSED', displayLabel: 'GTC', formType: 'GTC', statusAtEvaluation: 5 },
      ],
    });
    expect((await get()).stateGate).toEqual({
      passed: false,
      failedConditions: [{ label: 'SFC Status', statusLabel: 'Returned by PMU' }],
    });
  });

  it('flags a State where no ULB has started its forms', async () => {
    expect((await get()).noneStarted).toBe(false);
    redisStore.clear();
    const none = Object.fromEntries(ULBS.map((u) => [u.ulbId, ['INELIGIBLE', null]])) as typeof AUDITED_EVIDENCE;
    eligibility.resolveUlbLevelEligibility.mockResolvedValue({ perCriterion: criteria(none) });
    expect((await get()).noneStarted).toBe(true);
  });

  it('keeps the cached build as plain JSON', async () => {
    await get();
    const cached = JSON.parse(redisStore.get(CACHE_KEY)!) as MohuaUlbEligibilityBuild;
    expect(cached.rows).toHaveLength(4);
    expect(cached.asOn).toEqual(expect.any(String));
  });
});
