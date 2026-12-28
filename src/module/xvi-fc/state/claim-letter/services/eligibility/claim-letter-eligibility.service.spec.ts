import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { ClaimLetterEligibilityService } from './claim-letter-eligibility.service';
import { ClaimEligibilityEvaluatorService } from 'src/module/xvi-fc/common/services/claim-eligibility-evaluator.service';
import { ExpectedUlbSetService } from 'src/module/xvi-fc/common/services/expected-ulb-set.service';
import { RedisService } from 'src/core/services/redis/redis.service';
import { ClaimLetterBatch } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { ClaimLetterBatchUlb } from 'src/schemas/xvi-fc/state/claim-letter-batch-ulb.schema';
import { ClaimLetterUlbLock } from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import { DevolutionFormulaForm } from 'src/schemas/xvi-fc/state/devolution-formula-form.schema';
import { DevolutionFormulaRow } from 'src/schemas/xvi-fc/state/devolution-formula-row.schema';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { EligibilityEvaluationResult } from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import { IFormJson } from 'src/master/form-json/interfaces/form-json.interface';
import { FormJsonService } from 'src/master/form-json/form-json.service';

/** Chainable Mongoose Query-like mock resolving to `value` once `.exec()` is called. */
function q<T>(value: T) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'lean']) {
    chain[m] = jest.fn().mockReturnValue(chain);
  }
  chain['exec'] = jest.fn().mockResolvedValue(value);
  return chain;
}

describe('ClaimLetterEligibilityService', () => {
  let service: ClaimLetterEligibilityService;
  let formJsonService: { findEnabledClaimEligibilitySources: jest.Mock };
  let evaluatorService: { evaluate: jest.Mock; evaluateUlbBulk: jest.Mock };
  let expectedUlbSetService: { resolve: jest.Mock };
  let redis: { get: jest.Mock; set: jest.Mock; del: jest.Mock };
  let devolutionFormModel: { findOne: jest.Mock };
  let devolutionRowModel: { find: jest.Mock };
  let batchModel: { find: jest.Mock };
  let batchUlbModel: { aggregate: jest.Mock; find?: jest.Mock };
  let ulbLockModel: { find: jest.Mock };

  const stateId = new Types.ObjectId().toString();
  const designYearId = new Types.ObjectId().toString();

  function devolutionSource(overrides: Partial<IFormJson> = {}): IFormJson {
    return {
      _id: new Types.ObjectId(),
      design_year: new Types.ObjectId(designYearId),
      formId: 24,
      type: 'DEVOLUTION_FORMULA',
      isActive: true,
      createdAt: new Date(),
      modifiedAt: new Date(),
      claimEligibility: {
        enabled: true,
        ruleVersion: 1,
        ownerLevel: 'STATE',
        evaluationLevel: 'FORM',
        yearScope: 'CURRENT_DESIGN_YEAR',
        applicableInstallments: [1],
        acceptedFormStatuses: [5, 7],
        source: {
          collection: 'xvifc_devolution_forms',
          fields: { designYear: 'year', state: 'state', currentFormStatus: 'currentFormStatus' },
        },
        evaluator: { type: 'FORM_STATUS' },
        exemption: { allowed: false },
        approval: { action: 'NO_ACTION' },
        rejection: { action: 'NO_ACTION' },
      },
      ...overrides,
    };
  }

  function evaluationResult(overrides: Partial<EligibilityEvaluationResult> = {}): EligibilityEvaluationResult {
    return {
      formId: 24,
      formJsonId: 'x',
      ruleVersion: 1,
      formType: 'DEVOLUTION_FORMULA',
      ownerLevel: 'STATE',
      evaluationLevel: 'FORM',
      formDocumentId: 'form-1',
      statusAtEvaluation: 5,
      result: 'PASSED',
      reasonCode: 'FORM_STATUS_ACCEPTED',
      evidence: {
        evidenceVersion: 1,
        resolvedFormStatus: 5,
        acceptedFormStatuses: [5, 7],
        sourceFormDocumentId: 'form-1',
        evaluatedAt: new Date().toISOString(),
      },
      ...overrides,
    };
  }

  beforeEach(async () => {
    formJsonService = { findEnabledClaimEligibilitySources: jest.fn() };
    evaluatorService = { evaluate: jest.fn(), evaluateUlbBulk: jest.fn() };
    expectedUlbSetService = { resolve: jest.fn().mockResolvedValue([]) };
    redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn(), del: jest.fn() };
    devolutionFormModel = { findOne: jest.fn() };
    devolutionRowModel = { find: jest.fn() };
    batchModel = { find: jest.fn().mockReturnValue(q([])) };
    batchUlbModel = { aggregate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([]) }) };
    ulbLockModel = { find: jest.fn().mockReturnValue(q([])) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClaimLetterEligibilityService,
        { provide: FormJsonService, useValue: formJsonService },
        { provide: ClaimEligibilityEvaluatorService, useValue: evaluatorService },
        { provide: ExpectedUlbSetService, useValue: expectedUlbSetService },
        { provide: RedisService, useValue: redis },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue('test') } },
        { provide: getModelToken(DevolutionFormulaForm.name), useValue: devolutionFormModel },
        { provide: getModelToken(DevolutionFormulaRow.name), useValue: devolutionRowModel },
        { provide: getModelToken(ClaimLetterBatch.name), useValue: batchModel },
        { provide: getModelToken(ClaimLetterBatchUlb.name), useValue: batchUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: ulbLockModel },
      ],
    }).compile();

    service = module.get<ClaimLetterEligibilityService>(ClaimLetterEligibilityService);
  });

  describe('evaluateStateLevelGate', () => {
    it('evaluates only STATE-owned sources applicable to the requested installment', async () => {
      const stateSource = devolutionSource();
      const ulbSource = devolutionSource({
        claimEligibility: { ...stateSource.claimEligibility!, ownerLevel: 'ULB' },
      });
      const installment2OnlySource = devolutionSource({
        claimEligibility: { ...stateSource.claimEligibility!, applicableInstallments: [2] },
      });
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([
        stateSource,
        ulbSource,
        installment2OnlySource,
      ]);
      evaluatorService.evaluate.mockResolvedValue(evaluationResult());

      await service.evaluateStateLevelGate(stateId, designYearId, 1);

      expect(evaluatorService.evaluate).toHaveBeenCalledTimes(1);
      expect(evaluatorService.evaluate).toHaveBeenCalledWith(stateSource, {
        stateId: new Types.ObjectId(stateId),
        designYearId,
        installment: 1,
      });
    });

    it('passes when every evaluated source is PASSED or EXEMPTED', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([devolutionSource()]);
      evaluatorService.evaluate.mockResolvedValue(evaluationResult({ result: 'EXEMPTED' }));

      const gate = await service.evaluateStateLevelGate(stateId, designYearId, 1);

      expect(gate.passed).toBe(true);
    });

    it('fails when any evaluated source is FAILED', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([devolutionSource()]);
      evaluatorService.evaluate.mockResolvedValue(evaluationResult({ result: 'FAILED', reasonCode: 'X' }));

      const gate = await service.evaluateStateLevelGate(stateId, designYearId, 1);

      expect(gate.passed).toBe(false);
      expect(gate.sources[0].reasonCode).toBe('X');
    });

    it('passes vacuously with an empty source list', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([]);

      const gate = await service.evaluateStateLevelGate(stateId, designYearId, 1);

      expect(gate.passed).toBe(true);
      expect(gate.sources).toEqual([]);
      expect(evaluatorService.evaluate).not.toHaveBeenCalled();
    });
  });

  describe('resolveUlbLevelEligibility', () => {
    const ulbA = new Types.ObjectId().toString();
    const ulbB = new Types.ObjectId().toString();
    const ulbC = new Types.ObjectId().toString();

    function ulbOwnedSource(overrides: Partial<IFormJson> = {}): IFormJson {
      return devolutionSource({
        formId: 32,
        type: 'SLB',
        claimEligibility: {
          ...devolutionSource().claimEligibility!,
          ownerLevel: 'ULB',
          displayLabel: 'SLB',
          displayDescription: 'SLB status must be submitted by the ULB.',
        },
        ...overrides,
      });
    }

    function formAndRowSource(overrides: Partial<IFormJson> = {}): IFormJson {
      return devolutionSource({
        formId: 23,
        type: 'ELECTED_BODY',
        claimEligibility: {
          ...devolutionSource().claimEligibility!,
          ownerLevel: 'STATE',
          evaluationLevel: 'FORM_AND_ROW',
        },
        ...overrides,
      });
    }

    it('filters to ULB-owned and FORM_AND_ROW sources applicable to the installment, ignoring plain STATE/FORM ones', async () => {
      const stateOnly = devolutionSource(); // ownerLevel STATE, evaluationLevel FORM — excluded
      const wrongInstallment = ulbOwnedSource({
        claimEligibility: { ...ulbOwnedSource().claimEligibility!, applicableInstallments: [2] },
      });
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([
        stateOnly,
        ulbOwnedSource(),
        formAndRowSource(),
        wrongInstallment,
      ]);
      evaluatorService.evaluateUlbBulk.mockResolvedValue({
        perUlb: new Map([[ulbA, 'ELIGIBLE']]),
        tally: { eligible: 1, ineligible: 0, exempted: 0, total: 1 },
        discretionaryExemptionStatusByUlbId: new Map(),
      });

      await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA]);

      expect(evaluatorService.evaluateUlbBulk).toHaveBeenCalledTimes(2);
    });

    it('a ULB stays eligible only if it is not INELIGIBLE on any qualifying source', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource(), formAndRowSource()]);
      evaluatorService.evaluateUlbBulk
        .mockResolvedValueOnce({
          perUlb: new Map([
            [ulbA, 'ELIGIBLE'],
            [ulbB, 'INELIGIBLE'],
          ]),
          tally: { eligible: 1, ineligible: 1, exempted: 0, total: 2 },
          discretionaryExemptionStatusByUlbId: new Map(),
        })
        .mockResolvedValueOnce({
          perUlb: new Map([
            [ulbA, 'EXEMPTED'],
            [ulbB, 'ELIGIBLE'],
          ]),
          tally: { eligible: 1, ineligible: 0, exempted: 1, total: 2 },
          discretionaryExemptionStatusByUlbId: new Map(),
        });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA, ulbB]);

      // ulbA: ELIGIBLE + EXEMPTED -> still eligible overall.
      expect(result.perUlbEligible.get(ulbA)).toBe(true);
      // ulbB: INELIGIBLE on the first source alone is enough to fail overall, despite passing the second.
      expect(result.perUlbEligible.get(ulbB)).toBe(false);
    });

    it('tracks which criterion(s) failed per ULB, falling back to the source type when displayLabel is unset', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource(), formAndRowSource()]);
      evaluatorService.evaluateUlbBulk
        .mockResolvedValueOnce({
          // ulbOwnedSource (SLB) — ulbA and ulbC fail this one.
          perUlb: new Map([
            [ulbA, 'INELIGIBLE'],
            [ulbB, 'ELIGIBLE'],
            [ulbC, 'INELIGIBLE'],
          ]),
          tally: { eligible: 1, ineligible: 2, exempted: 0, total: 3 },
          discretionaryExemptionStatusByUlbId: new Map(),
        })
        .mockResolvedValueOnce({
          // formAndRowSource (ELECTED_BODY, no displayLabel set) — only ulbB fails this one.
          perUlb: new Map([
            [ulbA, 'ELIGIBLE'],
            [ulbB, 'INELIGIBLE'],
            [ulbC, 'INELIGIBLE'],
          ]),
          tally: { eligible: 1, ineligible: 2, exempted: 0, total: 3 },
          discretionaryExemptionStatusByUlbId: new Map(),
        });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA, ulbB, ulbC]);

      expect(result.perUlbFailedCriteria.get(ulbA)).toEqual([{ type: 'SLB', label: 'SLB', shortLabel: 'SLB' }]);
      expect(result.perUlbFailedCriteria.get(ulbB)).toEqual([
        { type: 'ELECTED_BODY', label: 'ELECTED_BODY', shortLabel: 'ELECTED_BODY' },
      ]);
      expect(result.perUlbFailedCriteria.get(ulbC)).toEqual([
        { type: 'SLB', label: 'SLB', shortLabel: 'SLB' },
        { type: 'ELECTED_BODY', label: 'ELECTED_BODY', shortLabel: 'ELECTED_BODY' },
      ]);
    });

    it('names each failed criterion by type and label, shortLabel falling back to label when unset', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([
        ulbOwnedSource({
          claimEligibility: { ...ulbOwnedSource().claimEligibility!, displayLabel: 'SLB', shortLabel: 'SLB' },
        }),
        formAndRowSource(), // no displayLabel/shortLabel set at all
      ]);
      evaluatorService.evaluateUlbBulk
        .mockResolvedValueOnce({
          // Nobody fails SLB in this batch...
          perUlb: new Map([[ulbA, 'ELIGIBLE']]),
          tally: { eligible: 1, ineligible: 0, exempted: 0, total: 1 },
          discretionaryExemptionStatusByUlbId: new Map(),
        })
        .mockResolvedValueOnce({
          perUlb: new Map([[ulbA, 'INELIGIBLE']]),
          tally: { eligible: 0, ineligible: 1, exempted: 0, total: 1 },
          discretionaryExemptionStatusByUlbId: new Map(),
        });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA]);

      // ...so only the failed source is named for the ULB.
      expect(result.perUlbFailedCriteria.get(ulbA)).toEqual([
        { type: 'ELECTED_BODY', label: 'ELECTED_BODY', shortLabel: 'ELECTED_BODY' },
      ]);
    });

    it('routes ownerLevel: ULB sources into standaloneCriteria and FORM_AND_ROW sources into rowTalliesByFormId, keyed by formId', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource(), formAndRowSource()]);
      const slbTally = { eligible: 5, ineligible: 2, exempted: 0, total: 7 };
      const eulbTally = { eligible: 10, ineligible: 3, exempted: 1, total: 14 };
      evaluatorService.evaluateUlbBulk
        .mockResolvedValueOnce({ perUlb: new Map(), tally: slbTally, discretionaryExemptionStatusByUlbId: new Map() })
        .mockResolvedValueOnce({ perUlb: new Map(), tally: eulbTally, discretionaryExemptionStatusByUlbId: new Map() });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA]);

      expect(result.standaloneCriteria).toEqual([
        { displayLabel: 'SLB', displayDescription: 'SLB status must be submitted by the ULB.', tally: slbTally },
      ]);
      expect(result.rowTalliesByFormId.get(23)).toEqual(eulbTally);
    });

    it('captures rowEvidenceByUlbId into rowEvidenceByFormId, keyed by formId (FORM_AND_ROW sources only)', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource(), formAndRowSource()]);
      const rowEvidence = new Map([
        [ulbA, { bucket: 'ELIGIBLE' as const, rowDocumentId: 'row-1', rowStatusAtEvaluation: 7, datasetVersion: null }],
      ]);
      evaluatorService.evaluateUlbBulk
        // SLB (ownerLevel: 'ULB') — flat-document source, no rowEvidenceByUlbId at all.
        .mockResolvedValueOnce({
          perUlb: new Map(),
          tally: { eligible: 0, ineligible: 0, exempted: 0, total: 0 },
          discretionaryExemptionStatusByUlbId: new Map(),
        })
        // Elected Body (FORM_AND_ROW) — row-collection source, carries rowEvidenceByUlbId.
        .mockResolvedValueOnce({
          perUlb: new Map(),
          tally: { eligible: 1, ineligible: 0, exempted: 0, total: 1 },
          discretionaryExemptionStatusByUlbId: new Map(),
          rowEvidenceByUlbId: rowEvidence,
        });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA]);

      expect(result.rowEvidenceByFormId.get(23)).toBe(rowEvidence);
      // ownerLevel: 'ULB' sources aren't row-collection sources — no entry keyed by their formId.
      expect(result.rowEvidenceByFormId.has(32)).toBe(false);
    });

    it('sets an empty rowEvidenceByFormId entry for a FORM_AND_ROW source whose evaluator returned no rowEvidenceByUlbId', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([formAndRowSource()]);
      evaluatorService.evaluateUlbBulk.mockResolvedValue({
        perUlb: new Map(),
        tally: { eligible: 0, ineligible: 0, exempted: 0, total: 0 },
        discretionaryExemptionStatusByUlbId: new Map(),
      });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA]);

      expect(result.rowEvidenceByFormId.get(23)).toEqual(new Map());
    });

    it('lists perCriterion by displayOrder (unset last) with buckets, row evidence and exemption statuses', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([
        ulbOwnedSource({
          claimEligibility: { ...ulbOwnedSource().claimEligibility!, displayLabel: 'SLB', displayOrder: 5 },
        }),
        formAndRowSource({
          claimEligibility: {
            ...formAndRowSource().claimEligibility!,
            letterColumnLabel: 'Election Status',
            displayOrder: 1,
          },
        }),
        devolutionSource(), // STATE/FORM only - not a ULB-bulk criterion
      ]);
      const slbBuckets = new Map([[ulbA, 'INELIGIBLE' as const]]);
      const ebEvidence = new Map([
        [
          ulbA,
          {
            bucket: 'ELIGIBLE' as const,
            rowDocumentId: 'row-1',
            rowStatusAtEvaluation: 7,
            datasetVersion: 1,
            rowValue: '6th Schedule',
            rowAccepted: true,
          },
        ],
      ]);
      evaluatorService.evaluateUlbBulk
        .mockResolvedValueOnce({
          perUlb: slbBuckets,
          tally: { eligible: 0, ineligible: 1, exempted: 0, total: 1 },
          discretionaryExemptionStatusByUlbId: new Map(),
        })
        .mockResolvedValueOnce({
          perUlb: new Map([[ulbA, 'ELIGIBLE']]),
          tally: { eligible: 1, ineligible: 0, exempted: 0, total: 1 },
          rowEvidenceByUlbId: ebEvidence,
          discretionaryExemptionStatusByUlbId: new Map([[ulbA, 7]]),
        });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA]);

      expect(result.perCriterion.map((c) => [c.formId, c.letterColumnLabel, c.displayOrder])).toEqual([
        [23, 'Election Status', 1],
        [32, 'SLB', 5], // falls back to displayLabel
      ]);
      expect(result.perCriterion[0].rowEvidence).toBe(ebEvidence);
      expect(result.perCriterion[0].discretionaryExemptions).toEqual(new Map([[ulbA, 7]]));
      expect(result.perCriterion[1].buckets).toBe(slbBuckets);
      expect(result.perCriterion[1].rowEvidence).toEqual(new Map());
    });

    it('marks an ended elected body term on the failed criterion and notes ended / ending terms', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([
        formAndRowSource({
          claimEligibility: { ...formAndRowSource().claimEligibility!, shortLabel: 'Elected Bodies' },
        }),
      ]);
      const row = (bucket: 'ELIGIBLE' | 'INELIGIBLE' | 'EXEMPTED', expiry?: object, rowAccepted = true) => ({
        bucket,
        rowDocumentId: 'r',
        rowStatusAtEvaluation: 15,
        datasetVersion: 1,
        rowValue: 'Constituted',
        rowAccepted,
        exemptionId: null,
        exemptionStatus: null,
        exemptionKind: null,
        ...(expiry ? { expiry } : {}),
      });
      const ended = { state: 'ENDED', expiresOn: '2026-12-20', daysLeft: -2 };
      const ulbD = new Types.ObjectId().toString();
      evaluatorService.evaluateUlbBulk.mockResolvedValue({
        perUlb: new Map([
          [ulbA, 'INELIGIBLE'],
          [ulbB, 'ELIGIBLE'],
          [ulbC, 'EXEMPTED'],
          [ulbD, 'INELIGIBLE'],
        ]),
        tally: { eligible: 1, ineligible: 2, exempted: 1, exemptedUnderReview: 0, total: 4 },
        rowEvidenceByUlbId: new Map([
          [ulbA, row('INELIGIBLE', ended)],
          [ulbB, row('ELIGIBLE', { state: 'FLAGGED', expiresOn: '2026-12-26', daysLeft: 4 })],
          [ulbC, row('EXEMPTED', ended)],
          // Pending review: the plain reason wins, not the ended term.
          [ulbD, row('INELIGIBLE', ended, false)],
        ]),
        discretionaryExemptionStatusByUlbId: new Map(),
      });
      const asOf = new Date('2026-12-22T00:00:00.000Z');

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA, ulbB, ulbC, ulbD], {
        asOf,
      });

      expect(evaluatorService.evaluateUlbBulk).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ asOf }));
      expect(result.perUlbFailedCriteria.get(ulbA)?.[0].termEnded).toEqual({ endedOn: '2026-12-20' });
      expect(result.perUlbFailedCriteria.get(ulbD)?.[0].termEnded).toBeUndefined();
      expect(result.perUlbExpiryNotes.get(ulbA)).toEqual([
        { label: 'Elected Bodies', state: 'ENDED', expiresOn: '2026-12-20', daysLeft: -2 },
      ]);
      expect(result.perUlbExpiryNotes.get(ulbB)).toEqual([
        { label: 'Elected Bodies', state: 'FLAGGED', expiresOn: '2026-12-26', daysLeft: 4 },
      ]);
      expect(result.perUlbExpiryNotes.has(ulbC)).toBe(false);
    });

    it('notes an exemption under MoHUA review on an exempted ULB and a rejected one on a failing ULB', async () => {
      const ulbD = new Types.ObjectId().toString();
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource()]);
      evaluatorService.evaluateUlbBulk.mockResolvedValue({
        perUlb: new Map([
          [ulbA, 'EXEMPTED'],
          [ulbB, 'INELIGIBLE'],
          [ulbC, 'EXEMPTED'],
          [ulbD, 'ELIGIBLE'],
        ]),
        tally: { eligible: 1, ineligible: 1, exempted: 2, exemptedUnderReview: 1, total: 4 },
        // A under review, B rejected, C approved, D rejected but has since met the condition.
        discretionaryExemptionStatusByUlbId: new Map([
          [ulbA, 5],
          [ulbB, 6],
          [ulbC, 7],
          [ulbD, 6],
        ]),
      });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA, ulbB, ulbC, ulbD]);

      expect(result.perUlbExemptionNotes).toEqual(
        new Map([
          [ulbA, [{ label: 'SLB', status: 'UNDER_REVIEW' }]],
          [ulbB, [{ label: 'SLB', status: 'REJECTED' }]],
        ]),
      );
      expect(result.perUlbEligible.get(ulbA)).toBe(true);
      expect(result.perUlbEligible.get(ulbB)).toBe(false);
    });

    it('notes an automatic new-ULB exemption, with or without its record, apart from a request', async () => {
      const evidence = (exemptionKind: string | null, statusAtEvaluation: number | null = null) => ({
        bucket: 'EXEMPTED',
        formDocumentId: null,
        statusAtEvaluation,
        exemptionId: null,
        exemptionStatus: null,
        exemptionKind,
      });
      const provisional = ulbOwnedSource();
      provisional.claimEligibility = { ...provisional.claimEligibility!, shortLabel: 'Provisional FS' };
      const exempt = new Map([
        [ulbA, 'EXEMPTED' as const],
        [ulbB, 'EXEMPTED' as const],
        [ulbC, 'EXEMPTED' as const],
      ]);
      const tally = { eligible: 0, ineligible: 0, exempted: 3, exemptedUnderReview: 0, total: 3 };
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource(), provisional]);
      evaluatorService.evaluateUlbBulk
        // SLB: A by its record, B by its own list with no record (and an old rejected request), C by a request.
        .mockResolvedValueOnce({
          perUlb: exempt,
          tally,
          formEvidenceByUlbId: new Map([
            [ulbA, evidence('AUTO_NEW_ULB_STUB', 12)],
            [ulbB, evidence('AUTO_NEW_ULB_NO_DOCUMENT')],
            [ulbC, evidence('DISCRETIONARY_ULB')],
          ]),
          discretionaryExemptionStatusByUlbId: new Map([
            [ulbB, 6],
            [ulbC, 5],
          ]),
        })
        // Provisional: A has a request under review.
        .mockResolvedValueOnce({
          perUlb: new Map([[ulbA, 'EXEMPTED']]),
          tally,
          formEvidenceByUlbId: new Map([[ulbA, evidence('DISCRETIONARY_ULB')]]),
          discretionaryExemptionStatusByUlbId: new Map([[ulbA, 5]]),
        });

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA, ulbB, ulbC]);

      expect(result.perUlbExemptionNotes).toEqual(
        new Map([
          [
            ulbA,
            [
              { label: 'SLB', status: 'AUTOMATIC' },
              { label: 'Provisional FS', status: 'UNDER_REVIEW' },
            ],
          ],
          [ulbB, [{ label: 'SLB', status: 'AUTOMATIC' }]],
          [ulbC, [{ label: 'SLB', status: 'UNDER_REVIEW' }]],
        ]),
      );
    });

    it('every expected ULB defaults to eligible when there are no qualifying sources at all', async () => {
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([devolutionSource()]); // STATE/FORM only

      const result = await service.resolveUlbLevelEligibility(stateId, designYearId, 1, [ulbA, ulbB]);

      expect(result.perUlbEligible).toEqual(
        new Map([
          [ulbA, true],
          [ulbB, true],
        ]),
      );
      expect(evaluatorService.evaluateUlbBulk).not.toHaveBeenCalled();
    });
  });

  describe('evaluateStateLevelGateForDisplay', () => {
    it('returns the cached value without recomputing when present in Redis', async () => {
      const cachedGate = { passed: true, sources: [evaluationResult()] };
      redis.get.mockResolvedValue(JSON.stringify(cachedGate));

      const result = await service.evaluateStateLevelGateForDisplay(stateId, designYearId, 1);

      expect(result).toEqual(cachedGate);
      expect(formJsonService.findEnabledClaimEligibilitySources).not.toHaveBeenCalled();
    });

    it('computes and caches the result on a cache miss', async () => {
      redis.get.mockResolvedValue(null);
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([devolutionSource()]);
      evaluatorService.evaluate.mockResolvedValue(evaluationResult());

      const result = await service.evaluateStateLevelGateForDisplay(stateId, designYearId, 1);

      expect(result.passed).toBe(true);
      expect(redis.set).toHaveBeenCalledWith(expect.stringContaining('stateGate'), JSON.stringify(result), 30);
    });

    it('computes it fresh when Redis cannot be read or written', async () => {
      redis.get.mockRejectedValue(new Error('Redis down'));
      redis.set.mockRejectedValue(new Error('Redis down'));
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([devolutionSource()]);
      evaluatorService.evaluate.mockResolvedValue(evaluationResult());

      await expect(service.evaluateStateLevelGateForDisplay(stateId, designYearId, 1)).resolves.toEqual(
        expect.objectContaining({ passed: true }),
      );
    });
  });

  describe('resolveUlbLevelEligibilityForDisplay', () => {
    const ulbA = new Types.ObjectId().toString();
    const ulbB = new Types.ObjectId().toString();

    it('narrows a cached full-state result to the requested subset without recomputing', async () => {
      const cached = {
        perUlbEligible: [
          [ulbA, true],
          [ulbB, false],
        ],
        standaloneCriteria: [],
        rowTalliesByFormId: [],
        perUlbFailedCriteria: [[ulbB, [{ type: 'SLB', label: 'SLB', shortLabel: 'SLB' }]]],
      };
      redis.get.mockResolvedValue(JSON.stringify(cached));

      const result = await service.resolveUlbLevelEligibilityForDisplay(stateId, designYearId, 1, [ulbA]);

      expect(result.perUlbEligible).toEqual(new Map([[ulbA, true]]));
      expect(result.perUlbFailedCriteria.size).toBe(0);
      // Cached before exemption notes existed: read as none.
      expect(result.perUlbExemptionNotes.size).toBe(0);
      expect(expectedUlbSetService.resolve).not.toHaveBeenCalled();
      expect(formJsonService.findEnabledClaimEligibilitySources).not.toHaveBeenCalled();
    });

    it('keeps exemption notes in the cache and narrows them to the requested ULBs', async () => {
      const cached = {
        perUlbEligible: [
          [ulbA, true],
          [ulbB, false],
        ],
        standaloneCriteria: [],
        rowTalliesByFormId: [],
        perUlbFailedCriteria: [],
        perUlbExemptionNotes: [
          [ulbA, [{ label: 'Audited Accounts', status: 'AUTOMATIC' }]],
          [ulbB, [{ label: 'Audited Accounts', status: 'REJECTED' }]],
        ],
      };
      redis.get.mockResolvedValue(JSON.stringify(cached));

      const result = await service.resolveUlbLevelEligibilityForDisplay(stateId, designYearId, 1, [ulbA]);

      expect(result.perUlbExemptionNotes).toEqual(
        new Map([[ulbA, [{ label: 'Audited Accounts', status: 'AUTOMATIC' }]]]),
      );
    });

    it('keeps expiry notes in the cache, keyed by the IST day, and narrows them', async () => {
      const note = { label: 'Elected Bodies', state: 'FLAGGED', expiresOn: '2026-12-26', daysLeft: 4 };
      redis.get.mockResolvedValue(
        JSON.stringify({
          perUlbEligible: [
            [ulbA, true],
            [ulbB, true],
          ],
          standaloneCriteria: [],
          rowTalliesByFormId: [],
          perUlbFailedCriteria: [],
          perUlbExpiryNotes: [
            [ulbA, [note]],
            [ulbB, [note]],
          ],
        }),
      );

      const result = await service.resolveUlbLevelEligibilityForDisplay(stateId, designYearId, 1, [ulbA]);

      expect(result.perUlbExpiryNotes).toEqual(new Map([[ulbA, [note]]]));
      expect(redis.get).toHaveBeenCalledWith(expect.stringMatching(/:ulbLevel:.*:1:\d{4}-\d{2}-\d{2}$/));
    });

    it('computes and caches the FULL expected-ULB-set result on a cache miss, then narrows to the caller-requested subset', async () => {
      redis.get.mockResolvedValue(null);
      expectedUlbSetService.resolve.mockResolvedValue([
        { ulbId: ulbA, name: 'A', censusCode: null, sbCode: null },
        { ulbId: ulbB, name: 'B', censusCode: null, sbCode: null },
      ]);
      const ulbOwnedSource = devolutionSource({
        formId: 32,
        type: 'SLB',
        claimEligibility: { ...devolutionSource().claimEligibility!, ownerLevel: 'ULB' },
      });
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource]);
      evaluatorService.evaluateUlbBulk.mockResolvedValue({
        perUlb: new Map([
          [ulbA, 'ELIGIBLE'],
          [ulbB, 'INELIGIBLE'],
        ]),
        tally: { eligible: 1, ineligible: 1, exempted: 0, total: 2 },
        discretionaryExemptionStatusByUlbId: new Map(),
      });

      const result = await service.resolveUlbLevelEligibilityForDisplay(stateId, designYearId, 1, [ulbA]);

      // Computed over the FULL expected set (both ULBs) regardless of the caller only asking about ulbA.
      const [, ctxArg] = evaluatorService.evaluateUlbBulk.mock.calls[0] as [unknown, { expectedUlbIds: string[] }];
      expect(ctxArg.expectedUlbIds).toEqual([ulbA, ulbB]);
      // The returned result is narrowed down to just what this caller asked about.
      expect(result.perUlbEligible).toEqual(new Map([[ulbA, true]]));
      expect(redis.set).toHaveBeenCalled();
    });

    it('uses the caller-supplied fullExpectedUlbIds on a cache miss instead of re-resolving the full set', async () => {
      redis.get.mockResolvedValue(null);
      const ulbOwnedSource = devolutionSource({
        formId: 32,
        type: 'SLB',
        claimEligibility: { ...devolutionSource().claimEligibility!, ownerLevel: 'ULB' },
      });
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([ulbOwnedSource]);
      evaluatorService.evaluateUlbBulk.mockResolvedValue({
        perUlb: new Map([
          [ulbA, 'ELIGIBLE'],
          [ulbB, 'INELIGIBLE'],
        ]),
        tally: { eligible: 1, ineligible: 1, exempted: 0, total: 2 },
        discretionaryExemptionStatusByUlbId: new Map(),
      });

      const result = await service.resolveUlbLevelEligibilityForDisplay(stateId, designYearId, 1, [ulbA], [ulbA, ulbB]);

      expect(expectedUlbSetService.resolve).not.toHaveBeenCalled();
      const [, ctxArg] = evaluatorService.evaluateUlbBulk.mock.calls[0] as [unknown, { expectedUlbIds: string[] }];
      expect(ctxArg.expectedUlbIds).toEqual([ulbA, ulbB]);
      expect(result.perUlbEligible).toEqual(new Map([[ulbA, true]]));
    });

    it('never serializes rowEvidenceByFormId into the cache, and returns it empty — no display consumer reads it', async () => {
      redis.get.mockResolvedValue(null);
      expectedUlbSetService.resolve.mockResolvedValue([{ ulbId: ulbA, name: 'A', censusCode: null, sbCode: null }]);
      const formAndRowSource = devolutionSource({
        formId: 23,
        type: 'ELECTED_BODY',
        claimEligibility: {
          ...devolutionSource().claimEligibility!,
          ownerLevel: 'STATE',
          evaluationLevel: 'FORM_AND_ROW',
        },
      });
      formJsonService.findEnabledClaimEligibilitySources.mockResolvedValue([formAndRowSource]);
      evaluatorService.evaluateUlbBulk.mockResolvedValue({
        perUlb: new Map([[ulbA, 'ELIGIBLE']]),
        tally: { eligible: 1, ineligible: 0, exempted: 0, total: 1 },
        discretionaryExemptionStatusByUlbId: new Map(),
        rowEvidenceByUlbId: new Map([
          [
            ulbA,
            { bucket: 'ELIGIBLE' as const, rowDocumentId: 'row-1', rowStatusAtEvaluation: 7, datasetVersion: null },
          ],
        ]),
      });

      const result = await service.resolveUlbLevelEligibilityForDisplay(stateId, designYearId, 1, [ulbA]);

      expect(result.rowEvidenceByFormId.size).toBe(0);
      const [, cachedPayload] = redis.set.mock.calls[0] as [string, string];
      expect(cachedPayload).not.toContain('rowEvidenceByFormId');
      expect(cachedPayload).not.toContain('row-1');
    });
  });

  describe('resolveDevolutionAllocations', () => {
    it('returns an empty map when no Devolution form exists yet', async () => {
      devolutionFormModel.findOne.mockReturnValue(q(null));

      const result = await service.resolveDevolutionAllocations(stateId, designYearId, 1);

      expect(result.size).toBe(0);
      expect(devolutionRowModel.find).not.toHaveBeenCalled();
    });

    it('bulk-resolves one map entry per active row with a positive installment1Amount', async () => {
      const formId = new Types.ObjectId();
      devolutionFormModel.findOne.mockReturnValue(q({ _id: formId, activeDatasetVersion: 3 }));
      const ulbId = new Types.ObjectId();
      const rowId = new Types.ObjectId();
      devolutionRowModel.find.mockReturnValue(q([{ _id: rowId, ulbId, installment1Amount: 12.5 }]));

      const result = await service.resolveDevolutionAllocations(stateId, designYearId, 1);

      expect(result.get(String(ulbId))).toEqual({
        allocatedAmount: 12.5,
        formDocumentId: String(formId),
        rowDocumentId: String(rowId),
        datasetVersion: 3,
      });
    });

    it('queries rows scoped to the active dataset version, active flag, and positive allocation only', async () => {
      const formId = new Types.ObjectId();
      devolutionFormModel.findOne.mockReturnValue(q({ _id: formId, activeDatasetVersion: 2 }));
      devolutionRowModel.find.mockReturnValue(q([]));

      await service.resolveDevolutionAllocations(stateId, designYearId, 1);

      const [filter] = devolutionRowModel.find.mock.calls[0] as [Record<string, unknown>];
      expect(filter['form']).toEqual(formId);
      expect(filter['datasetVersion']).toBe(2);
      expect(filter['isActive']).toBe(true);
      expect(filter['installment1Amount']).toEqual({ $gt: 0 });
    });

    it('reads installment2Amount, not installment1Amount, when resolving Installment 2 allocations', async () => {
      const formId = new Types.ObjectId();
      devolutionFormModel.findOne.mockReturnValue(q({ _id: formId, activeDatasetVersion: 1 }));
      const ulbId = new Types.ObjectId();
      const rowId = new Types.ObjectId();
      devolutionRowModel.find.mockReturnValue(q([{ _id: rowId, ulbId, installment2Amount: 7.25 }]));

      const result = await service.resolveDevolutionAllocations(stateId, designYearId, 2);

      const [filter] = devolutionRowModel.find.mock.calls[0] as [Record<string, unknown>];
      expect(filter['installment2Amount']).toEqual({ $gt: 0 });
      expect(filter['installment1Amount']).toBeUndefined();
      expect(result.get(String(ulbId))?.allocatedAmount).toBe(7.25);
    });
  });

  describe('getClaimStatusBreakdown', () => {
    it('computes all four fields from one find + one aggregate, bucketed by status', async () => {
      const ackId = new Types.ObjectId();
      const reviewId = new Types.ObjectId();
      const draftId = new Types.ObjectId();
      batchModel.find.mockReturnValue(
        q([
          { _id: ackId, currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA },
          { _id: reviewId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA },
          { _id: draftId, currentFormStatus: FORM_STATUS.IN_PROGRESS },
        ]),
      );
      batchUlbModel.aggregate.mockReturnValue({
        exec: jest.fn().mockResolvedValue([
          { _id: ackId, total: 3 },
          { _id: reviewId, total: 4 },
          { _id: draftId, total: 2 },
        ]),
      });

      const breakdown = await service.getClaimStatusBreakdown(stateId, designYearId, 1, 100);

      expect(batchModel.find).toHaveBeenCalledTimes(1);
      expect(batchUlbModel.aggregate).toHaveBeenCalledTimes(1);
      expect(breakdown).toEqual({
        totalAlreadyAcknowledged: 3,
        totalClaimInProgress: 4,
        totalClaimInDraft: 2,
        availableToClaim: 91,
      });
    });

    it('returns all zeros when no batches match any of the three statuses', async () => {
      batchModel.find.mockReturnValue(q([]));

      const breakdown = await service.getClaimStatusBreakdown(stateId, designYearId, 1, 100);

      expect(batchUlbModel.aggregate).not.toHaveBeenCalled();
      expect(breakdown).toEqual({
        totalAlreadyAcknowledged: 0,
        totalClaimInProgress: 0,
        totalClaimInDraft: 0,
        availableToClaim: 100,
      });
    });
  });

  describe('getFinancialOverview', () => {
    it('combines the state-wide allocation pool with the acknowledged/in-progress/draft breakdown', async () => {
      devolutionFormModel.findOne.mockReturnValue(q({ _id: new Types.ObjectId(), activeDatasetVersion: 1 }));
      devolutionRowModel.find.mockReturnValue(
        q([
          { _id: new Types.ObjectId(), ulbId: new Types.ObjectId(), installment1Amount: 10 },
          { _id: new Types.ObjectId(), ulbId: new Types.ObjectId(), installment1Amount: 15 },
        ]),
      );
      const ackId = new Types.ObjectId();
      const reviewId = new Types.ObjectId();
      const draftId = new Types.ObjectId();
      batchModel.find.mockReturnValue(
        q([
          { _id: ackId, currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA },
          { _id: reviewId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA },
          { _id: draftId, currentFormStatus: FORM_STATUS.IN_PROGRESS },
        ]),
      );
      batchUlbModel.aggregate.mockReturnValue({
        exec: jest.fn().mockResolvedValue([
          { _id: ackId, total: 5 },
          { _id: reviewId, total: 5 },
          { _id: draftId, total: 5 },
        ]),
      });

      const overview = await service.getFinancialOverview(stateId, designYearId, 1);

      expect(overview).toEqual({
        totalInstallmentAllocation: 25,
        totalAlreadyAcknowledged: 5,
        totalClaimInProgress: 5,
        totalClaimInDraft: 5,
        availableToClaim: 10,
      });
    });

    it('returns zeros for a state that has never had a Devolution form or any other claim activity', async () => {
      devolutionFormModel.findOne.mockReturnValue(q(null));
      batchModel.find.mockReturnValue(q([]));

      const overview = await service.getFinancialOverview(stateId, designYearId, 1);

      expect(overview).toEqual({
        totalInstallmentAllocation: 0,
        totalAlreadyAcknowledged: 0,
        totalClaimInProgress: 0,
        totalClaimInDraft: 0,
        availableToClaim: 0,
      });
    });

    it('excludes the given claim letter id from every status bucket when building the overview for a specific batch', async () => {
      devolutionFormModel.findOne.mockReturnValue(q(null));
      batchModel.find.mockReturnValue(q([]));
      const excludeId = new Types.ObjectId().toString();

      await service.getFinancialOverview(stateId, designYearId, 1, excludeId);

      for (const call of batchModel.find.mock.calls) {
        const [filter] = call as [Record<string, unknown>];
        expect(filter['_id']).toEqual({ $ne: new Types.ObjectId(excludeId) });
      }
    });
  });

  describe('resolveClaimedUlbIds', () => {
    it('returns the ULB ids of every ACTIVE/ACKNOWLEDGED lock for this state/year/installment', async () => {
      const ulbA = new Types.ObjectId();
      const ulbB = new Types.ObjectId();
      ulbLockModel.find.mockReturnValue(q([{ ulbId: ulbA }, { ulbId: ulbB }]));

      const result = await service.resolveClaimedUlbIds(stateId, designYearId, 1);

      expect(result).toEqual(new Set([String(ulbA), String(ulbB)]));
      const [filter] = ulbLockModel.find.mock.calls[0] as [Record<string, unknown>];
      expect(filter['state']).toEqual(new Types.ObjectId(stateId));
      expect(filter['year']).toEqual(new Types.ObjectId(designYearId));
      expect(filter['installment']).toBe(1);
      expect(filter['lockState']).toEqual({ $in: ['ACTIVE', 'ACKNOWLEDGED'] });
      expect(filter['claimLetter']).toBeUndefined();
    });

    it('excludes the given claim letter id when provided', async () => {
      ulbLockModel.find.mockReturnValue(q([]));
      const excludeId = new Types.ObjectId().toString();

      await service.resolveClaimedUlbIds(stateId, designYearId, 1, excludeId);

      const [filter] = ulbLockModel.find.mock.calls[0] as [Record<string, unknown>];
      expect(filter['claimLetter']).toEqual({ $ne: new Types.ObjectId(excludeId) });
    });
  });

  describe('resolveClaimedUlbBatches', () => {
    it("maps each locked ULB to its letter's number, resubmission and State status label in two queries", async () => {
      const ulbA = new Types.ObjectId();
      const ulbB = new Types.ObjectId();
      const ulbC = new Types.ObjectId();
      const batch1 = new Types.ObjectId();
      const batch2 = new Types.ObjectId();
      ulbLockModel.find.mockReturnValue(
        q([
          { ulbId: ulbA, claimLetter: batch1 },
          { ulbId: ulbB, claimLetter: batch1 },
          { ulbId: ulbC, claimLetter: batch2 },
        ]),
      );
      batchModel.find.mockReturnValue(
        q([
          { _id: batch1, batchNumber: 1, resubmissionNumber: 1, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO },
          // Saved before resubmissionNumber existed.
          { _id: batch2, batchNumber: 2, currentFormStatus: FORM_STATUS.IN_PROGRESS },
        ]),
      );

      const result = await service.resolveClaimedUlbBatches(stateId, designYearId, 1);

      const letter1 = { batchNumber: 1, resubmissionNumber: 1, statusLabel: 'Under Review by SO' };
      const letter2 = { batchNumber: 2, resubmissionNumber: 0, statusLabel: 'In Progress' };
      expect(result).toEqual(
        new Map([
          [String(ulbA), letter1],
          [String(ulbB), letter1],
          [String(ulbC), letter2],
        ]),
      );
      expect(ulbLockModel.find).toHaveBeenCalledTimes(1);
      expect(batchModel.find).toHaveBeenCalledTimes(1);
      const [batchFilter] = batchModel.find.mock.calls[0] as [{ _id: { $in: Types.ObjectId[] } }];
      expect(batchFilter._id.$in.map(String)).toEqual([String(batch1), String(batch2)]);
    });

    it('excludes the given claim letter id, as resolveClaimedUlbIds does', async () => {
      const excludeId = new Types.ObjectId().toString();

      await service.resolveClaimedUlbBatches(stateId, designYearId, 1, excludeId);

      const [filter] = ulbLockModel.find.mock.calls[0] as [Record<string, unknown>];
      expect(filter['lockState']).toEqual({ $in: ['ACTIVE', 'ACKNOWLEDGED'] });
      expect(filter['claimLetter']).toEqual({ $ne: new Types.ObjectId(excludeId) });
    });

    it('skips the batch query when nothing is locked', async () => {
      const result = await service.resolveClaimedUlbBatches(stateId, designYearId, 1);

      expect(result.size).toBe(0);
      expect(batchModel.find).not.toHaveBeenCalled();
    });

    it('keeps a locked ULB with a null batch number when its batch cannot be read', async () => {
      const ulbA = new Types.ObjectId();
      ulbLockModel.find.mockReturnValue(q([{ ulbId: ulbA, claimLetter: new Types.ObjectId() }]));

      const result = await service.resolveClaimedUlbBatches(stateId, designYearId, 1);

      expect(result.get(String(ulbA))).toEqual({ batchNumber: null, resubmissionNumber: 0, statusLabel: null });
    });
  });

  describe('resolveRemainingUlbIds', () => {
    it('returns expected ULBs that have no ACTIVE/ACKNOWLEDGED lock yet, regardless of eligibility', async () => {
      const claimed = new Types.ObjectId();
      const remaining = new Types.ObjectId();
      ulbLockModel.find.mockReturnValue(q([{ ulbId: claimed }]));

      const result = await service.resolveRemainingUlbIds(stateId, designYearId, 1, [
        String(claimed),
        String(remaining),
      ]);

      expect(result).toEqual([String(remaining)]);
    });

    it("does not exclude any claim letter — a batch's own already-drafted ULBs count as claimed", async () => {
      ulbLockModel.find.mockReturnValue(q([]));

      await service.resolveRemainingUlbIds(stateId, designYearId, 1, []);

      const [filter] = ulbLockModel.find.mock.calls[0] as [Record<string, unknown>];
      expect(filter['claimLetter']).toBeUndefined();
    });

    it('returns an empty array once every expected ULB is claimed', async () => {
      const ulbA = new Types.ObjectId();
      ulbLockModel.find.mockReturnValue(q([{ ulbId: ulbA }]));

      const result = await service.resolveRemainingUlbIds(stateId, designYearId, 1, [String(ulbA)]);

      expect(result).toEqual([]);
    });
  });

  describe('countBatchUlbsWithExemptionUnderReview', () => {
    const claimLetterId = new Types.ObjectId();
    const ulbA = new Types.ObjectId();
    const ulbB = new Types.ObjectId();

    it("counts the batch's ULBs that rely on an exemption still under MoHUA review", async () => {
      const ulbC = new Types.ObjectId();
      const find = jest.fn().mockReturnValue(q([{ ulbId: ulbA }, { ulbId: ulbB }, { ulbId: ulbC }]));
      Object.assign(batchUlbModel, { find });
      redis.get.mockResolvedValue(
        JSON.stringify({
          perUlbEligible: [
            [String(ulbA), true],
            [String(ulbB), false],
          ],
          standaloneCriteria: [],
          rowTalliesByFormId: [],
          perUlbFailedCriteria: [],
          perUlbExemptionNotes: [
            [String(ulbA), [{ label: 'Audited Accounts', status: 'UNDER_REVIEW' }]],
            [String(ulbB), [{ label: 'Audited Accounts', status: 'REJECTED' }]],
            [String(ulbC), [{ label: 'Audited Accounts', status: 'AUTOMATIC' }]],
          ],
        }),
      );

      const count = await service.countBatchUlbsWithExemptionUnderReview(claimLetterId, stateId, designYearId, 1);

      expect(count).toBe(1);
      expect(find).toHaveBeenCalledWith({ claimLetter: claimLetterId });
    });

    it('is 0 for a batch without ULBs, with no eligibility read', async () => {
      Object.assign(batchUlbModel, { find: jest.fn().mockReturnValue(q([])) });

      const count = await service.countBatchUlbsWithExemptionUnderReview(claimLetterId, stateId, designYearId, 1);

      expect(count).toBe(0);
      expect(redis.get).not.toHaveBeenCalled();
    });
  });

  describe('recheckClaimLetter', () => {
    const stateOid = new Types.ObjectId();
    const yearOid = new Types.ObjectId();
    const okUlb = new Types.ObjectId();
    const badUlb = new Types.ObjectId();
    const goneUlb = new Types.ObjectId();
    const scope = { _id: new Types.ObjectId(), state: stateOid, year: yearOid, installment: 1 as const };

    beforeEach(() => {
      batchUlbModel.find = jest.fn().mockReturnValue(
        q([
          { ulbId: okUlb, ulbSnapshot: { name: 'Khowai' } },
          { ulbId: badUlb, ulbSnapshot: { name: 'Kumarghat' } },
          { ulbId: goneUlb, ulbSnapshot: { name: 'Melaghar' } },
        ]),
      );
      // Melaghar is no longer active, so it is not in the State's expected set.
      expectedUlbSetService.resolve.mockResolvedValue([{ ulbId: String(okUlb) }, { ulbId: String(badUlb) }]);
      jest.spyOn(service, 'evaluateStateLevelGate').mockResolvedValue({ passed: true, sources: [] } as never);
      jest.spyOn(service, 'resolveUlbLevelEligibility').mockResolvedValue({
        perUlbEligible: new Map([
          [String(okUlb), true],
          [String(badUlb), false],
        ]),
      } as never);
    });

    it('names a ULB that fails its criteria and one no longer active, and keeps the eligible one', async () => {
      const result = await service.recheckClaimLetter(scope);

      expect(result.failedStateConditions).toEqual([]);
      expect(result.ineligibleUlbs).toEqual([
        { ulbId: String(badUlb), name: 'Kumarghat', reason: 'NOT_ELIGIBLE' },
        { ulbId: String(goneUlb), name: 'Melaghar', reason: 'NOT_ACTIVE' },
      ]);
      // Only active ULBs are evaluated against the criteria.
      expect(service.resolveUlbLevelEligibility).toHaveBeenCalledWith(
        String(stateOid),
        String(yearOid),
        1,
        [String(okUlb), String(badUlb)],
        {},
      );
    });

    it('lists the State-level conditions that now fail', async () => {
      jest.spyOn(service, 'evaluateStateLevelGate').mockResolvedValue({
        passed: false,
        sources: [
          { result: 'PASSED', displayLabel: 'SFC', formType: 'SFC' },
          { result: 'FAILED', displayLabel: 'Grant Transfer Certificate', formType: 'GTC' },
        ],
      } as never);

      const result = await service.recheckClaimLetter(scope);

      expect(result.failedStateConditions).toEqual(['Grant Transfer Certificate']);
    });

    it('reports nothing when every ULB still qualifies (e.g. one relying on a pending exemption)', async () => {
      batchUlbModel.find = jest.fn().mockReturnValue(q([{ ulbId: okUlb, ulbSnapshot: { name: 'Khowai' } }]));

      await expect(service.recheckClaimLetter(scope)).resolves.toEqual({ failedStateConditions: [], ineligibleUlbs: [] });
    });
  });
});
