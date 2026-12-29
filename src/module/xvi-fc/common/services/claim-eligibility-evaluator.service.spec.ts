import { Test, TestingModule } from '@nestjs/testing';
import { InternalServerErrorException } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { ClaimEligibilityEvaluatorService } from './claim-eligibility-evaluator.service';
import type { IFormJson } from 'src/master/form-json/interfaces/form-json.interface';
import type { ClaimEligibilityConfig } from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import { Ulb } from 'src/schemas/ulb.schema';
import { Year } from 'src/schemas/year.schema';
import { FormJsonConfigService } from 'src/master/form-json-config/form-json-config.service';
import { YearAccessService } from './year-access.service';
import { ExemptionResolverService } from './exemption-resolver.service';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';

/** Chainable Mongoose Query-like mock resolving to `value` once `.exec()` is called. */
function q<T>(value: T) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'lean']) chain[m] = jest.fn().mockReturnValue(chain);
  chain['exec'] = jest.fn().mockResolvedValue(value);
  return chain;
}

describe('ClaimEligibilityEvaluatorService', () => {
  let service: ClaimEligibilityEvaluatorService;
  let findOne: jest.Mock;
  let collection: jest.Mock;
  let connection: { collection: jest.Mock };
  let ulbModel: { find: jest.Mock };
  let yearModel: { findById: jest.Mock };
  let formJsonConfigService: { findByFormId: jest.Mock };
  let yearAccessService: { peekEntry: jest.Mock };
  let exemptionResolverService: { resolveDiscretionary: jest.Mock; resolveDiscretionaryBulk: jest.Mock };

  const stateId = new Types.ObjectId();
  const designYearId = new Types.ObjectId().toString();

  const devolutionConfig: ClaimEligibilityConfig = {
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
    evaluator: { type: 'FORM_STATUS', config: { installmentField: 'installment' } },
    exemption: { allowed: false },
    approval: { action: 'NO_ACTION' },
    rejection: { action: 'NO_ACTION' },
  };

  function sourceFormJson(overrides: Partial<IFormJson> = {}): IFormJson {
    return {
      _id: new Types.ObjectId(),
      design_year: new Types.ObjectId(designYearId),
      formId: 24,
      type: 'DEVOLUTION_FORMULA',
      isActive: true,
      createdAt: new Date(),
      modifiedAt: new Date(),
      claimEligibility: devolutionConfig,
      ...overrides,
    };
  }

  beforeEach(async () => {
    findOne = jest.fn();
    collection = jest.fn().mockReturnValue({ findOne });
    connection = { collection };

    ulbModel = { find: jest.fn() };
    yearModel = { findById: jest.fn() };
    formJsonConfigService = { findByFormId: jest.fn().mockResolvedValue(null) };
    yearAccessService = { peekEntry: jest.fn() };
    // Default: no discretionary requests on record, so existing (pre-discretionary) behavior is unchanged.
    exemptionResolverService = {
      resolveDiscretionary: jest.fn().mockResolvedValue(null),
      resolveDiscretionaryBulk: jest.fn().mockResolvedValue(new Map()),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClaimEligibilityEvaluatorService,
        { provide: getConnectionToken(), useValue: connection },
        { provide: getModelToken(Ulb.name), useValue: ulbModel },
        { provide: getModelToken(Year.name), useValue: yearModel },
        // Default: exemption never applies, so existing (pre-dynamic-year-access) behavior is unchanged.
        { provide: FormJsonConfigService, useValue: formJsonConfigService },
        { provide: YearAccessService, useValue: yearAccessService },
        { provide: ExemptionResolverService, useValue: exemptionResolverService },
      ],
    }).compile();

    service = module.get<ClaimEligibilityEvaluatorService>(ClaimEligibilityEvaluatorService);
  });

  it('throws when the formJson has no enabled claimEligibility config', async () => {
    const doc = sourceFormJson({ claimEligibility: null });
    await expect(service.evaluate(doc, { stateId, designYearId, installment: 1 })).rejects.toThrow(
      InternalServerErrorException,
    );
  });

  it('throws for an unsupported evaluator.type rather than silently passing', async () => {
    const doc = sourceFormJson({
      claimEligibility: { ...devolutionConfig, evaluator: { type: 'ONE_TIME_FORM_STATUS' } },
    });
    await expect(service.evaluate(doc, { stateId, designYearId, installment: 1 })).rejects.toThrow(
      /Unsupported claim-eligibility evaluator type/,
    );
  });

  it('queries the configured collection scoped by design year, state, and installment', async () => {
    findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 5 });

    await service.evaluate(sourceFormJson(), { stateId, designYearId, installment: 1 });

    expect(collection).toHaveBeenCalledWith('xvifc_devolution_forms');
    const [query] = findOne.mock.calls[0] as [Record<string, unknown>];
    expect((query['year'] as Types.ObjectId).toString()).toBe(designYearId);
    expect(query['state']).toBe(stateId);
    expect(query['installment']).toBe(1);
  });

  it('adds source.match to the query without letting it override the scoping filters', async () => {
    findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 5 });
    const matchConfig: ClaimEligibilityConfig = {
      ...devolutionConfig,
      source: { ...devolutionConfig.source, match: { sectionType: 'audited', state: 'spoofed' } },
    };

    await service.evaluate(sourceFormJson({ claimEligibility: matchConfig }), {
      stateId,
      designYearId,
      installment: 1,
    });

    const [query] = findOne.mock.calls[0] as [Record<string, unknown>];
    expect(query['sectionType']).toBe('audited');
    expect(query['state']).toBe(stateId);
  });

  it('omits the design-year filter for a SUBMISSION_PERIOD_SINGLETON source (e.g. Bank Account)', async () => {
    findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 5 });
    const singletonConfig: ClaimEligibilityConfig = { ...devolutionConfig, yearScope: 'SUBMISSION_PERIOD_SINGLETON' };

    await service.evaluate(sourceFormJson({ claimEligibility: singletonConfig }), {
      stateId,
      designYearId,
      installment: 1,
    });

    const [query] = findOne.mock.calls[0] as [Record<string, unknown>];
    expect(query).not.toHaveProperty('year');
    expect(query['state']).toBe(stateId);
  });

  it('returns PASSED when the resolved form status is in acceptedFormStatuses', async () => {
    const formDocId = new Types.ObjectId();
    findOne.mockResolvedValue({ _id: formDocId, currentFormStatus: 5 });

    const result = await service.evaluate(sourceFormJson(), { stateId, designYearId, installment: 1 });

    expect(result.result).toBe('PASSED');
    expect(result.statusAtEvaluation).toBe(5);
    expect(result.formDocumentId).toBe(String(formDocId));
    expect(result.evidence).toMatchObject({
      evidenceVersion: 1,
      resolvedFormStatus: 5,
      sourceFormDocumentId: String(formDocId),
    });
  });

  it('returns FAILED when the resolved form status is not in acceptedFormStatuses', async () => {
    findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 2 });

    const result = await service.evaluate(sourceFormJson(), { stateId, designYearId, installment: 1 });

    expect(result.result).toBe('FAILED');
    expect(result.reasonCode).toBe('FORM_STATUS_2_NOT_ACCEPTED');
  });

  it('returns FAILED with null identity fields when no source document exists yet', async () => {
    findOne.mockResolvedValue(null);

    const result = await service.evaluate(sourceFormJson(), { stateId, designYearId, installment: 1 });

    expect(result.result).toBe('FAILED');
    expect(result.reasonCode).toBe('SOURCE_FORM_NOT_FOUND');
    expect(result.formDocumentId).toBeNull();
    expect(result.statusAtEvaluation).toBeNull();
    expect(result.evidence).toMatchObject({ resolvedFormStatus: null, sourceFormDocumentId: null });
  });

  it('copies displayLabel/displayDescription/checklistRoute/checklistSummary from the config onto both PASSED and not-found results', async () => {
    const withDisplayCopy = sourceFormJson({
      claimEligibility: {
        ...devolutionConfig,
        displayLabel: 'Devolution Formula',
        displayDescription: 'Devolution Formula must be submitted by the state.',
        checklistRoute: '../ulb-wise-allocation',
        checklistSummary: 'Upload the Excel file showing grant amounts and devolution formula for each ULB',
      },
    });

    findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 5 });
    const passed = await service.evaluate(withDisplayCopy, { stateId, designYearId, installment: 1 });
    expect(passed.displayLabel).toBe('Devolution Formula');
    expect(passed.displayDescription).toBe('Devolution Formula must be submitted by the state.');
    expect(passed.checklistRoute).toBe('../ulb-wise-allocation');
    expect(passed.checklistSummary).toBe(
      'Upload the Excel file showing grant amounts and devolution formula for each ULB',
    );

    findOne.mockResolvedValue(null);
    const notFound = await service.evaluate(withDisplayCopy, { stateId, designYearId, installment: 1 });
    expect(notFound.displayLabel).toBe('Devolution Formula');
    expect(notFound.displayDescription).toBe('Devolution Formula must be submitted by the state.');
    expect(notFound.checklistRoute).toBe('../ulb-wise-allocation');
    expect(notFound.checklistSummary).toBe(
      'Upload the Excel file showing grant amounts and devolution formula for each ULB',
    );
  });

  it('leaves displayLabel/displayDescription/checklistRoute/checklistSummary undefined when the config has none', async () => {
    findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 5 });

    const result = await service.evaluate(sourceFormJson(), { stateId, designYearId, installment: 1 });

    expect(result.displayLabel).toBeUndefined();
    expect(result.displayDescription).toBeUndefined();
    expect(result.checklistRoute).toBeUndefined();
    expect(result.checklistSummary).toBeUndefined();
  });

  it('never branches on a hardcoded formId anywhere in its evaluation logic', () => {
    // Structural guard against reintroducing `if (formId === 24)`-style special-casing (brain
    // §3.1) — the evaluator must stay driven entirely by the passed-in config.
    const serviceSource = ClaimEligibilityEvaluatorService.toString();
    expect(serviceSource).not.toMatch(/formId\s*===\s*24/);
  });

  describe('evaluate - discretionary exemption (state-level, single result)', () => {
    const exemptDevolutionConfig: ClaimEligibilityConfig = { ...devolutionConfig, exemption: { allowed: true } };

    it('returns EXEMPTED with no source document, when an Approved discretionary exemption exists', async () => {
      findOne.mockResolvedValue(null);
      exemptionResolverService.resolveDiscretionary.mockResolvedValue({
        requestId: new Types.ObjectId('6ab630c411607f9d6540b099'),
        currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
        decidedAt: new Date(),
        mohuaRemarks: null,
      });
      const doc = sourceFormJson({ claimEligibility: exemptDevolutionConfig });

      const result = await service.evaluate(doc, { stateId, designYearId, installment: 1 });

      expect(result.result).toBe('EXEMPTED');
      expect(result.reasonCode).toBe('DISCRETIONARY_EXEMPTION_APPROVED');
      expect(result.exemptionId).toBe('6ab630c411607f9d6540b099');
      expect(result.exemptionStatus).toBe(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA);
      expect(result.exemptionKind).toBe('DISCRETIONARY_STATE');
      expect(result.formDocumentId).toBeNull();
      expect(exemptionResolverService.resolveDiscretionary).toHaveBeenCalledWith(
        null,
        new Types.ObjectId(designYearId),
        24,
        stateId,
      );
    });

    it('overrides a real source document stuck at a non-accepted status, when an Approved discretionary exemption exists', async () => {
      const formDocId = new Types.ObjectId();
      findOne.mockResolvedValue({ _id: formDocId, currentFormStatus: 2 });
      exemptionResolverService.resolveDiscretionary.mockResolvedValue({
        requestId: new Types.ObjectId('6ab630c411607f9d6540b099'),
        currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
        decidedAt: new Date(),
        mohuaRemarks: null,
      });
      const doc = sourceFormJson({ claimEligibility: exemptDevolutionConfig });

      const result = await service.evaluate(doc, { stateId, designYearId, installment: 1 });

      // A later, authoritative MoHUA decision overrides the real (but non-accepted) document
      // status - same "exemption always wins" precedence as the bulk per-ULB paths.
      expect(result.result).toBe('EXEMPTED');
      expect(result.exemptionId).toBe('6ab630c411607f9d6540b099');
      // Evidence from the real document is still preserved, not discarded.
      expect(result.formDocumentId).toBe(String(formDocId));
      expect(result.statusAtEvaluation).toBe(2);
    });

    it('stays PASSED/FAILED, unaffected, when config.exemption.allowed is false', async () => {
      findOne.mockResolvedValue(null);
      exemptionResolverService.resolveDiscretionary.mockResolvedValue({
        requestId: new Types.ObjectId(),
        currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
        decidedAt: new Date(),
        mohuaRemarks: null,
      });
      const doc = sourceFormJson(); // devolutionConfig: exemption.allowed: false

      const result = await service.evaluate(doc, { stateId, designYearId, installment: 1 });

      expect(result.result).toBe('FAILED');
      expect(result.reasonCode).toBe('SOURCE_FORM_NOT_FOUND');
      expect(result.exemptionId).toBeNull();
      expect(exemptionResolverService.resolveDiscretionary).not.toHaveBeenCalled();
    });

    it('returns EXEMPTED while the discretionary request is still under MoHUA review, with its own reason code', async () => {
      findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 2 });
      exemptionResolverService.resolveDiscretionary.mockResolvedValue({
        requestId: new Types.ObjectId('6ab630c411607f9d6540b099'),
        currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
        decidedAt: null,
        mohuaRemarks: null,
      });
      const doc = sourceFormJson({ claimEligibility: exemptDevolutionConfig });

      const result = await service.evaluate(doc, { stateId, designYearId, installment: 1 });

      expect(result.result).toBe('EXEMPTED');
      expect(result.reasonCode).toBe('DISCRETIONARY_EXEMPTION_PENDING');
      expect(result.exemptionId).toBe('6ab630c411607f9d6540b099');
      expect(result.exemptionStatus).toBe(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
    });

    it('does not override when the discretionary request was rejected', async () => {
      findOne.mockResolvedValue({ _id: new Types.ObjectId(), currentFormStatus: 2 });
      exemptionResolverService.resolveDiscretionary.mockResolvedValue({
        requestId: new Types.ObjectId(),
        currentFormStatus: FORM_STATUS.RETURNED_BY_MOHUA,
        decidedAt: new Date(),
        mohuaRemarks: 'Not justified.',
      });
      const doc = sourceFormJson({ claimEligibility: exemptDevolutionConfig });

      const result = await service.evaluate(doc, { stateId, designYearId, installment: 1 });

      expect(result.result).toBe('FAILED');
      expect(result.reasonCode).toBe('FORM_STATUS_2_NOT_ACCEPTED');
      expect(result.exemptionId).toBeNull();
      expect(result.exemptionStatus).toBeNull();
    });
  });

  // ─── evaluateUlbBulk ────────────────────────────────────────────────────────

  describe('evaluateUlbBulk', () => {
    const expectedUlbIds = [new Types.ObjectId().toString(), new Types.ObjectId().toString()];
    const [ulbA, ulbB] = expectedUlbIds;

    /** name -> {findOne, find} — lets one test query two different collections (row +
     *  parent) with independent mocked responses, unlike the outer file's single shared mock. */
    let byCollection: Record<string, { findOne: jest.Mock; find: jest.Mock }>;

    function mockCollection(name: string, docs: Record<string, unknown>[] = []): void {
      byCollection[name] = {
        findOne: jest.fn().mockResolvedValue(null),
        find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue(docs) }),
      };
    }

    beforeEach(() => {
      byCollection = {};
      collection.mockImplementation((name: string) => byCollection[name] ?? mockCollection(name));
    });

    const slbConfig: ClaimEligibilityConfig = {
      enabled: true,
      ruleVersion: 1,
      ownerLevel: 'ULB',
      evaluationLevel: 'FORM',
      yearScope: 'CURRENT_DESIGN_YEAR',
      applicableInstallments: [1],
      acceptedFormStatuses: [3],
      source: {
        collection: 'xvifc_slb_forms',
        fields: { designYear: 'year', ulb: 'ulb', currentFormStatus: 'currentFormStatus' },
      },
      evaluator: { type: 'FORM_STATUS' },
      exemption: { allowed: false },
      approval: { action: 'NO_ACTION' },
      rejection: { action: 'NO_ACTION' },
    };

    it('FORM_STATUS bulk: buckets by acceptedFormStatuses and defaults a missing ULB to ineligible', async () => {
      mockCollection('xvifc_slb_forms', [
        { ulb: new Types.ObjectId(ulbA), currentFormStatus: 3 },
        { ulb: new Types.ObjectId(ulbB), currentFormStatus: 2 },
      ]);
      const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: slbConfig });
      const thirdUlb = new Types.ObjectId().toString();

      const { perUlb, tally } = await service.evaluateUlbBulk(doc, {
        stateId,
        designYearId,
        expectedUlbIds: [...expectedUlbIds, thirdUlb],
      });

      expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
      expect(perUlb.get(ulbB)).toBe('INELIGIBLE'); // status 2, not accepted
      expect(perUlb.get(thirdUlb)).toBe('INELIGIBLE'); // no SLB document at all
      expect(tally).toEqual({ eligible: 1, ineligible: 2, exempted: 0, exemptedUnderReview: 0, total: 3 });
    });

    it('FORM_STATUS bulk: bounds the query to expectedUlbIds via $in (SLB has no state field to filter by)', async () => {
      mockCollection('xvifc_slb_forms', []);
      const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: slbConfig });

      await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds });

      const [query] = byCollection['xvifc_slb_forms'].find.mock.calls[0] as [Record<string, unknown>];
      const ulbFilter = query['ulb'] as { $in: Types.ObjectId[] };
      expect(ulbFilter.$in.map((id) => id.toString())).toEqual(expectedUlbIds);
    });

    it('FORM_STATUS bulk: filters by design year for the default CURRENT_DESIGN_YEAR scope', async () => {
      mockCollection('xvifc_slb_forms', []);
      const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: slbConfig });

      await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds });

      const [query] = byCollection['xvifc_slb_forms'].find.mock.calls[0] as [Record<string, unknown>];
      expect((query['year'] as Types.ObjectId).toString()).toBe(designYearId);
    });

    it('FORM_STATUS bulk: omits the design-year filter and still matches a ULB submitted in an earlier design year, for a SUBMISSION_PERIOD_SINGLETON source (e.g. Bank Account)', async () => {
      const earlierDesignYearId = new Types.ObjectId();
      mockCollection('xvifc_bankaccounts', [
        { ulb: new Types.ObjectId(ulbA), currentFormStatus: 5, designYear: earlierDesignYearId },
      ]);
      const singletonConfig: ClaimEligibilityConfig = {
        ...slbConfig,
        yearScope: 'SUBMISSION_PERIOD_SINGLETON',
        acceptedFormStatuses: [5, 7, 8],
        source: {
          collection: 'xvifc_bankaccounts',
          fields: { designYear: 'designYear', ulb: 'ulb', currentFormStatus: 'currentFormStatus' },
        },
      };
      const doc = sourceFormJson({ formId: 33, type: 'BANK_ACCOUNT', claimEligibility: singletonConfig });

      const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

      expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
      const [query] = byCollection['xvifc_bankaccounts'].find.mock.calls[0] as [Record<string, unknown>];
      expect(query).not.toHaveProperty('designYear');
    });

    describe('xvi-fc dynamic year access - EXEMPTED bucket', () => {
      const exemptSlbConfig: ClaimEligibilityConfig = {
        ...slbConfig,
        exemption: { allowed: true, targetLevel: 'FORM_STATUS' },
      };

      it('a document with EXEMPTED_ACKNOWLEDGED status is always EXEMPTED, regardless of acceptedFormStatuses', async () => {
        mockCollection('xvifc_slb_forms', [{ ulb: new Types.ObjectId(ulbA), currentFormStatus: 12 }]);
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: exemptSlbConfig });

        const { perUlb, tally } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        expect(tally).toEqual({ eligible: 0, ineligible: 0, exempted: 1, exemptedUnderReview: 0, total: 1 });
        // Never needs the Ulb/formJsonConfig lookup - the document's own status is sufficient.
        expect(formJsonConfigService.findByFormId).not.toHaveBeenCalled();
      });

      it('a ULB with no document is EXEMPTED when isApplicableForExemption is set and yearAccess says exempt', async () => {
        mockCollection('xvifc_slb_forms', []);
        formJsonConfigService.findByFormId.mockResolvedValue({ formId: 32, isApplicableForExemption: true });
        yearModel.findById.mockReturnValue(q({ _id: designYearId, year: '2026-27' }));
        ulbModel.find.mockReturnValue(q([{ _id: new Types.ObjectId(ulbA), startYear: 2026, yearAccess: {} }]));
        yearAccessService.peekEntry.mockResolvedValue({
          yearEnabled: true,
          yearId: designYearId,
          disabledFormIds: [32],
        });
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: exemptSlbConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
      });

      it('stays INELIGIBLE (unaffected) when config.exemption.allowed is false, even with no document', async () => {
        mockCollection('xvifc_slb_forms', []);
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: slbConfig }); // exemption.allowed: false

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
        expect(formJsonConfigService.findByFormId).not.toHaveBeenCalled(); // zero extra cost for non-exemptable forms
      });

      it('stays INELIGIBLE when formJsonConfig.isApplicableForExemption is false even though config.exemption.allowed is true', async () => {
        mockCollection('xvifc_slb_forms', []);
        formJsonConfigService.findByFormId.mockResolvedValue({ formId: 32, isApplicableForExemption: false });
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: exemptSlbConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
      });

      it('never re-classifies a document with a real, non-exempt status - golden rule (a ULB with data is judged on it)', async () => {
        mockCollection('xvifc_slb_forms', [{ ulb: new Types.ObjectId(ulbA), currentFormStatus: 2 }]); // IN_PROGRESS
        formJsonConfigService.findByFormId.mockResolvedValue({ formId: 32, isApplicableForExemption: true });
        yearModel.findById.mockReturnValue(q({ _id: designYearId, year: '2026-27' }));
        ulbModel.find.mockReturnValue(q([{ _id: new Types.ObjectId(ulbA), startYear: 2026, yearAccess: {} }]));
        yearAccessService.peekEntry.mockResolvedValue({
          yearEnabled: true,
          yearId: designYearId,
          disabledFormIds: [32],
        });
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: exemptSlbConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        // Has a real document with status 2 (not in acceptedFormStatuses [3]) - stays INELIGIBLE,
        // never EXEMPTED, even though yearAccess would otherwise say exempt.
        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
      });

      it('discretionary exemption overrides a document with a real, non-exempt status - MoHUA approval always wins', async () => {
        mockCollection('xvifc_slb_forms', [{ ulb: new Types.ObjectId(ulbA), currentFormStatus: 2 }]); // IN_PROGRESS
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbA, { currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }]]),
        );
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: exemptSlbConfig });

        const { perUlb, tally } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        expect(tally).toEqual({ eligible: 0, ineligible: 0, exempted: 1, exemptedUnderReview: 0, total: 1 });
      });

      it('a request under MoHUA review exempts too and is tallied as under review; a rejected one does not', async () => {
        mockCollection('xvifc_slb_forms', [
          { ulb: new Types.ObjectId(ulbA), currentFormStatus: 2 },
          { ulb: new Types.ObjectId(ulbB), currentFormStatus: 2 },
        ]);
        const statuses = new Map([
          [ulbA, { requestId: new Types.ObjectId(), currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }],
          [ulbB, { requestId: new Types.ObjectId(), currentFormStatus: FORM_STATUS.RETURNED_BY_MOHUA }],
        ]);
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(statuses);
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: exemptSlbConfig });

        const { perUlb, tally, discretionaryExemptionStatusByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA, ulbB],
        });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        expect(perUlb.get(ulbB)).toBe('INELIGIBLE');
        expect(tally).toEqual({ eligible: 0, ineligible: 1, exempted: 1, exemptedUnderReview: 1, total: 2 });
        // Every filed request's status, so the claim letter can say why a ULB failed.
        expect(discretionaryExemptionStatusByUlbId).toEqual(
          new Map([
            [ulbA, FORM_STATUS.UNDER_REVIEW_BY_MOHUA],
            [ulbB, FORM_STATUS.RETURNED_BY_MOHUA],
          ]),
        );
      });

      it('returns each ULB form document, status and exemption as evidence for the claim snapshot', async () => {
        const docA = new Types.ObjectId();
        const docB = new Types.ObjectId();
        const requestId = new Types.ObjectId();
        mockCollection('xvifc_slb_forms', [
          { _id: docA, ulb: new Types.ObjectId(ulbA), currentFormStatus: 3 },
          { _id: docB, ulb: new Types.ObjectId(ulbB), currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED },
        ]);
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbA, { requestId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }]]),
        );
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: exemptSlbConfig });

        const { formEvidenceByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA, ulbB],
        });

        expect(formEvidenceByUlbId?.get(ulbA)).toEqual({
          bucket: 'EXEMPTED',
          formDocumentId: String(docA),
          statusAtEvaluation: 3,
          exemptionId: String(requestId),
          exemptionStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
          exemptionKind: 'DISCRETIONARY_ULB',
        });
        expect(formEvidenceByUlbId?.get(ulbB)).toEqual({
          bucket: 'EXEMPTED',
          formDocumentId: String(docB),
          statusAtEvaluation: FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
          exemptionId: null,
          exemptionStatus: null,
          exemptionKind: 'AUTO_NEW_ULB_STUB',
        });
      });
    });

    it('FORM_STATUS bulk: resolves a dotted currentFormStatus path', async () => {
      mockCollection('xvifc_slb_forms', [
        { ulb: new Types.ObjectId(ulbA), review: { form_status_id: 5 } },
        { ulb: new Types.ObjectId(ulbB), review: { form_status_id: 2 } },
      ]);
      const dottedConfig: ClaimEligibilityConfig = {
        ...slbConfig,
        acceptedFormStatuses: [5, 7],
        source: {
          collection: 'xvifc_slb_forms',
          fields: { designYear: 'year', ulb: 'ulb', currentFormStatus: 'review.form_status_id' },
        },
      };
      const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: dottedConfig });

      const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds });

      expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
      expect(perUlb.get(ulbB)).toBe('INELIGIBLE');
    });

    it('FORM_STATUS bulk: Annual Accounts reads only its own section document via source.match', async () => {
      mockCollection('xvifc_annualaccounts', [
        { ulb: new Types.ObjectId(ulbA), form_status_id: 8 },
        { ulb: new Types.ObjectId(ulbB), form_status_id: 3 },
      ]);
      const auditedConfig: ClaimEligibilityConfig = {
        ...slbConfig,
        acceptedFormStatuses: [5, 7, 8],
        source: {
          collection: 'xvifc_annualaccounts',
          match: { sectionType: 'audited' },
          fields: { designYear: 'design_year', state: 'state', ulb: 'ulb', currentFormStatus: 'form_status_id' },
        },
      };
      const doc = sourceFormJson({ formId: 30, type: 'ANNUAL_ACCOUNT_AUDITED', claimEligibility: auditedConfig });

      const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds });

      const [query] = byCollection['xvifc_annualaccounts'].find.mock.calls[0] as [Record<string, unknown>];
      expect(query['sectionType']).toBe('audited');
      expect(query['state']).toBe(stateId);
      expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
      expect(perUlb.get(ulbB)).toBe('INELIGIBLE');
    });

    const electedBodyRowConfig: ClaimEligibilityConfig = {
      enabled: true,
      ruleVersion: 1,
      ownerLevel: 'ULB',
      evaluationLevel: 'ROW',
      yearScope: 'CURRENT_DESIGN_YEAR',
      applicableInstallments: [1],
      acceptedFormStatuses: [],
      source: {
        rowCollection: 'xvifc_elected_ulb_rows',
        rowFields: {
          ulb: 'ulbId',
          designYear: 'year',
          state: 'state',
          isActive: 'isActive',
          datasetVersion: 'datasetVersion',
        },
        parentCollection: 'xvifc_elected_ulb_forms',
        parentFields: { designYear: 'year', state: 'state', activeDatasetVersion: 'activeDatasetVersion' },
      },
      evaluator: {
        type: 'ROW_STATUS_AND_FIELDS',
        config: {
          rowStatusField: 'electedBodyStatus',
          rowEligibleValues: ['Constituted'],
          rowIneligibleValues: ['Not Constituted'],
          rowExemptedValues: ['Exempt'],
          defaultWhenNoRow: 'INELIGIBLE',
        },
      },
      exemption: { allowed: false },
      approval: { action: 'NO_ACTION' },
      rejection: { action: 'NO_ACTION' },
    };

    it('ROW_STATUS_AND_FIELDS bulk: buckets Constituted/Not Constituted/Exempt into eligible/ineligible/exempted', async () => {
      const ulbC = new Types.ObjectId().toString();
      mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 2 }]);
      mockCollection('xvifc_elected_ulb_rows', [
        { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted' },
        { ulbId: new Types.ObjectId(ulbB), electedBodyStatus: 'Not Constituted' },
        { ulbId: new Types.ObjectId(ulbC), electedBodyStatus: 'Exempt' },
      ]);
      const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: electedBodyRowConfig });

      const { perUlb, tally } = await service.evaluateUlbBulk(doc, {
        stateId,
        designYearId,
        expectedUlbIds: [ulbA, ulbB, ulbC],
      });

      expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
      expect(perUlb.get(ulbB)).toBe('INELIGIBLE');
      expect(perUlb.get(ulbC)).toBe('EXEMPTED');
      expect(tally).toEqual({ eligible: 1, ineligible: 1, exempted: 1, exemptedUnderReview: 0, total: 3 });
    });

    it('ROW_STATUS_AND_FIELDS bulk: resolves the parent form’s activeDatasetVersion and filters rows by it', async () => {
      const formFindOne = jest.fn().mockResolvedValue({ activeDatasetVersion: 4 });
      byCollection['xvifc_elected_ulb_forms'] = { findOne: formFindOne, find: jest.fn() };
      const rowFind = jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) });
      byCollection['xvifc_elected_ulb_rows'] = { findOne: jest.fn(), find: rowFind };
      const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: electedBodyRowConfig });

      await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds });

      expect(formFindOne).toHaveBeenCalled();
      const [rowQuery] = rowFind.mock.calls[0] as [Record<string, unknown>];
      expect(rowQuery['datasetVersion']).toBe(4);
    });

    it('defaults a ULB with no row to defaultWhenNoRow, per source', async () => {
      mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
      mockCollection('xvifc_elected_ulb_rows', []); // no rows for anyone
      const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: electedBodyRowConfig });

      const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

      expect(perUlb.get(ulbA)).toBe('INELIGIBLE'); // Elected Body's configured default
    });

    describe('ROW_STATUS_AND_FIELDS bulk - exemption (both mechanisms)', () => {
      const exemptElectedBodyRowConfig: ClaimEligibilityConfig = {
        ...electedBodyRowConfig,
        exemption: { allowed: true, targetLevel: 'ROW_ELIGIBILITY' },
      };

      it('a ULB with no row is EXEMPTED when it has an Approved discretionary exemption', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', []); // no rows for anyone
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbA, { currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }]]),
        );
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptElectedBodyRowConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        expect(exemptionResolverService.resolveDiscretionaryBulk).toHaveBeenCalledWith(
          [new Types.ObjectId(ulbA)],
          new Types.ObjectId(designYearId),
          23,
        );
      });

      it('a ULB with no row is EXEMPTED when isApplicableForExemption is set and yearAccess says exempt (automatic)', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', []);
        formJsonConfigService.findByFormId.mockResolvedValue({ formId: 23, isApplicableForExemption: true });
        yearModel.findById.mockReturnValue(q({ _id: designYearId, year: '2026-27' }));
        ulbModel.find.mockReturnValue(q([{ _id: new Types.ObjectId(ulbA), startYear: 2026, yearAccess: {} }]));
        yearAccessService.peekEntry.mockResolvedValue({
          yearEnabled: true,
          yearId: designYearId,
          disabledFormIds: [23],
        });
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptElectedBodyRowConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
      });

      it('automatic and discretionary each independently exempt a different no-row ULB in the same call', async () => {
        const ulbC = new Types.ObjectId().toString();
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', []);
        formJsonConfigService.findByFormId.mockResolvedValue({ formId: 23, isApplicableForExemption: true });
        yearModel.findById.mockReturnValue(q({ _id: designYearId, year: '2026-27' }));
        ulbModel.find.mockReturnValue(q([{ _id: new Types.ObjectId(ulbA), startYear: 2026, yearAccess: {} }]));
        yearAccessService.peekEntry.mockResolvedValue({
          yearEnabled: true,
          yearId: designYearId,
          disabledFormIds: [23],
        });
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbC, { currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }]]),
        );
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptElectedBodyRowConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA, ulbC],
        });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED'); // automatic
        expect(perUlb.get(ulbC)).toBe('EXEMPTED'); // discretionary
      });

      it('stays at defaultWhenNoRow when config.exemption.allowed is false, even with an Approved discretionary exemption', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', []);
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbA, { currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }]]),
        );
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: electedBodyRowConfig }); // exemption.allowed: false

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
        expect(exemptionResolverService.resolveDiscretionaryBulk).not.toHaveBeenCalled();
      });

      it('discretionary exemption overrides a ULB that already has a real row - MoHUA approval always wins', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', [
          { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Not Constituted' },
        ]);
        const requestId = new Types.ObjectId('6ab630c411607f9d6540b099');
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbA, { requestId, currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }]]),
        );
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptElectedBodyRowConfig });

        const { perUlb, tally, rowEvidenceByUlbId, discretionaryExemptionStatusByUlbId } =
          await service.evaluateUlbBulk(doc, {
            stateId,
            designYearId,
            expectedUlbIds: [ulbA],
          });

        // A later, authoritative MoHUA decision overrides the real (but now moot) row data.
        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        expect(tally).toEqual({ eligible: 0, ineligible: 0, exempted: 1, exemptedUnderReview: 0, total: 1 });
        expect(discretionaryExemptionStatusByUlbId).toEqual(
          new Map([[ulbA, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA]]),
        );
        // Still frozen as evidence (with the real row's own fields) so claim-letter assembly
        // doesn't fall back to the state-level source's own result for this ULB.
        expect(rowEvidenceByUlbId?.get(ulbA)).toEqual({
          bucket: 'EXEMPTED',
          rowDocumentId: expect.any(String),
          rowStatusAtEvaluation: null,
          datasetVersion: null, // mockCollection's findOne always resolves null; unrelated to this test
          rowValue: 'Not Constituted',
          rowAccepted: null, // no rowFormStatusField configured
          exemptionId: '6ab630c411607f9d6540b099',
          exemptionStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
          exemptionKind: 'DISCRETIONARY_ULB',
        });
      });

      it('automatic exemption never overrides a ULB that already has a real row - golden rule (unchanged)', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', [
          { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Not Constituted' },
        ]);
        formJsonConfigService.findByFormId.mockResolvedValue({ formId: 23, isApplicableForExemption: true });
        yearModel.findById.mockReturnValue(q({ _id: designYearId, year: '2026-27' }));
        ulbModel.find.mockReturnValue(q([{ _id: new Types.ObjectId(ulbA), startYear: 2026, yearAccess: {} }]));
        yearAccessService.peekEntry.mockResolvedValue({
          yearEnabled: true,
          yearId: designYearId,
          disabledFormIds: [23],
        });
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptElectedBodyRowConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        // Has a real row with status 'Not Constituted' - stays INELIGIBLE, never EXEMPTED, even
        // though yearAccess would otherwise say exempt. The automatic golden rule (documented in
        // common/services/CLAUDE.md) is unchanged by the discretionary precedence flip above.
        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
        // Golden rule means it's never even queried for a ULB that already has a row.
        expect(formJsonConfigService.findByFormId).not.toHaveBeenCalled();
      });

      it('automatic exemption of a no-row ULB is frozen as evidence too, same as discretionary', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', []);
        formJsonConfigService.findByFormId.mockResolvedValue({ formId: 23, isApplicableForExemption: true });
        yearModel.findById.mockReturnValue(q({ _id: designYearId, year: '2026-27' }));
        ulbModel.find.mockReturnValue(q([{ _id: new Types.ObjectId(ulbA), startYear: 2026, yearAccess: {} }]));
        yearAccessService.peekEntry.mockResolvedValue({
          yearEnabled: true,
          yearId: designYearId,
          disabledFormIds: [23],
        });
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptElectedBodyRowConfig });

        const { perUlb, rowEvidenceByUlbId, discretionaryExemptionStatusByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA],
        });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        // Automatic exemptions are not "requested" ones, so the claim letter shows them as Yes.
        expect(discretionaryExemptionStatusByUlbId.size).toBe(0);
        expect(rowEvidenceByUlbId?.get(ulbA)).toEqual({
          bucket: 'EXEMPTED',
          rowDocumentId: null,
          rowStatusAtEvaluation: null,
          datasetVersion: null, // mockCollection's findOne always resolves null; unrelated to this test
          rowValue: null,
          rowAccepted: null,
          exemptionId: null,
          exemptionStatus: null,
          exemptionKind: 'AUTO_NEW_ULB_NO_DOCUMENT',
        });
      });

      it('queries discretionary exemption even when every ULB already has a row, but skips the automatic lookup', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', [
          { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted' },
        ]);
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptElectedBodyRowConfig });

        await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        // Discretionary must see every expected ULB, not just the ones missing a row, since it
        // can override real data too.
        expect(exemptionResolverService.resolveDiscretionaryBulk).toHaveBeenCalledWith(
          [new Types.ObjectId(ulbA)],
          new Types.ObjectId(designYearId),
          23,
        );
        // Automatic's golden rule keeps it scoped to ULBs missing data - none here, so it's
        // never queried at all.
        expect(formJsonConfigService.findByFormId).not.toHaveBeenCalled();
      });
    });

    it('FC-Unspent-shaped source (no parentCollection, boolean field, defaultWhenNoRow: ELIGIBLE) skips the dataset-version lookup entirely', async () => {
      const fcUnspentRowConfig: ClaimEligibilityConfig = {
        ...electedBodyRowConfig,
        source: {
          rowCollection: 'xvifc_unspent_state_form_rows',
          rowFields: { ulb: 'ulbId', designYear: 'year', state: 'state', isActive: 'isActive' },
        },
        evaluator: {
          type: 'ROW_STATUS_AND_FIELDS',
          config: { rowStatusField: 'eligibility', rowEligibleValues: [true], defaultWhenNoRow: 'ELIGIBLE' },
        },
      };
      const parentFindOne = jest.fn();
      byCollection['xvifc_unspent_state_forms'] = { findOne: parentFindOne, find: jest.fn() };
      mockCollection('xvifc_unspent_state_form_rows', [{ ulbId: new Types.ObjectId(ulbA), eligibility: false }]);
      const doc = sourceFormJson({ formId: 25, type: 'FC_UNSPENT_STATE', claimEligibility: fcUnspentRowConfig });

      const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds });

      expect(parentFindOne).not.toHaveBeenCalled();
      expect(perUlb.get(ulbA)).toBe('INELIGIBLE'); // eligibility: false
      expect(perUlb.get(ulbB)).toBe('ELIGIBLE'); // no row at all -> defaultWhenNoRow
    });

    describe('new Request Exemption reasons go through the same generic path', () => {
      it.each([
        { formId: 36, type: 'DUR', collection: 'xvifc_dur_forms', fields: { designYear: 'design_year', ulb: 'ulb' } },
        {
          formId: 33,
          type: 'BANK_ACCOUNT',
          collection: 'xvifc_bankaccounts',
          fields: { designYear: 'designYear', ulb: 'ulb' },
        },
      ])('formId $formId: an approved request exempts a ULB whose document is still in progress', async (form) => {
        mockCollection(form.collection, [{ ulb: new Types.ObjectId(ulbA), currentFormStatus: 2 }]);
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbA, { currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }]]),
        );
        const config: ClaimEligibilityConfig = {
          ...slbConfig,
          source: { collection: form.collection, fields: { ...form.fields, currentFormStatus: 'currentFormStatus' } },
          exemption: { allowed: true, targetLevel: 'FORM_STATUS' },
        };
        const doc = sourceFormJson({ formId: form.formId, type: form.type, claimEligibility: config });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        expect(exemptionResolverService.resolveDiscretionaryBulk).toHaveBeenCalledWith(
          [new Types.ObjectId(ulbA)],
          new Types.ObjectId(designYearId),
          form.formId,
        );
      });

      it('formId 25: an approved request exempts a ULB whose unspent row is ineligible', async () => {
        mockCollection('xvifc_unspent_state_form_rows', [{ ulbId: new Types.ObjectId(ulbA), eligibility: false }]);
        exemptionResolverService.resolveDiscretionaryBulk.mockResolvedValue(
          new Map([[ulbA, { currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }]]),
        );
        const config: ClaimEligibilityConfig = {
          ...electedBodyRowConfig,
          source: {
            rowCollection: 'xvifc_unspent_state_form_rows',
            rowFields: { ulb: 'ulbId', designYear: 'year', state: 'state', isActive: 'isActive' },
          },
          evaluator: {
            type: 'ROW_STATUS_AND_FIELDS',
            config: { rowStatusField: 'eligibility', rowEligibleValues: [true], defaultWhenNoRow: 'ELIGIBLE' },
          },
          exemption: { allowed: true, targetLevel: 'ROW_ELIGIBILITY' },
        };
        const doc = sourceFormJson({ formId: 25, type: 'FC_UNSPENT_STATE', claimEligibility: config });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('EXEMPTED');
        expect(exemptionResolverService.resolveDiscretionaryBulk).toHaveBeenCalledWith(
          [new Types.ObjectId(ulbA)],
          new Types.ObjectId(designYearId),
          25,
        );
      });
    });

    it('dispatches on source shape, not evaluator.type — a FORM_STATUS config with rowCollection set still runs the row bucketing', async () => {
      // Mirrors Elected Body's real config: evaluator.type stays 'FORM_STATUS' (used by the
      // single-result evaluate() path for the state-level pass/fail line), but this method must
      // still route to row logic based on source.rowCollection being present.
      mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
      mockCollection('xvifc_elected_ulb_rows', [{ ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted' }]);
      const combinedConfig: ClaimEligibilityConfig = {
        ...electedBodyRowConfig,
        evaluator: { type: 'FORM_STATUS', config: electedBodyRowConfig.evaluator.config },
      };
      const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: combinedConfig });

      const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

      expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
    });

    it('throws when a config has neither source.collection nor source.rowCollection', async () => {
      const doc = sourceFormJson({ claimEligibility: { ...slbConfig, source: {} } });
      await expect(service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds })).rejects.toThrow(
        /has neither source.collection nor source.rowCollection/,
      );
    });

    it('throws when a ROW_STATUS_AND_FIELDS config is missing rowStatusField/defaultWhenNoRow', async () => {
      const doc = sourceFormJson({
        claimEligibility: {
          ...electedBodyRowConfig,
          evaluator: { type: 'ROW_STATUS_AND_FIELDS', config: { rowEligibleValues: ['Constituted'] } },
        },
      });
      await expect(service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds })).rejects.toThrow(
        /missing evaluator.config.rowStatusField/,
      );
    });

    describe('rowFormStatusField / rowAcceptedFormStatuses AND-condition', () => {
      const fcUnspentRowConfigWithFormStatus: ClaimEligibilityConfig = {
        ...electedBodyRowConfig,
        source: {
          rowCollection: 'xvifc_unspent_state_form_rows',
          rowFields: { ulb: 'ulbId', designYear: 'year', state: 'state', isActive: 'isActive' },
        },
        evaluator: {
          type: 'ROW_STATUS_AND_FIELDS',
          config: {
            rowStatusField: 'eligibility',
            rowEligibleValues: [true],
            defaultWhenNoRow: 'ELIGIBLE',
            rowFormStatusField: 'rowStatus',
            rowAcceptedFormStatuses: [5, 7],
          },
        },
      };

      it('buckets INELIGIBLE when the domain value is eligible but rowStatus is not accepted', async () => {
        mockCollection('xvifc_unspent_state_form_rows', [
          { ulbId: new Types.ObjectId(ulbA), eligibility: true, rowStatus: null },
        ]);
        const doc = sourceFormJson({
          formId: 25,
          type: 'FC_UNSPENT_STATE',
          claimEligibility: fcUnspentRowConfigWithFormStatus,
        });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
      });

      it('buckets ELIGIBLE when the domain value is eligible and rowStatus is accepted', async () => {
        mockCollection('xvifc_unspent_state_form_rows', [
          { ulbId: new Types.ObjectId(ulbA), eligibility: true, rowStatus: 7 },
        ]);
        const doc = sourceFormJson({
          formId: 25,
          type: 'FC_UNSPENT_STATE',
          claimEligibility: fcUnspentRowConfigWithFormStatus,
        });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
      });

      it('buckets an exempted row INELIGIBLE when rowStatus is not accepted — no exemption bypass', async () => {
        const exemptConfig: ClaimEligibilityConfig = {
          ...electedBodyRowConfig,
          evaluator: {
            type: 'ROW_STATUS_AND_FIELDS',
            config: {
              ...(electedBodyRowConfig.evaluator.config as Record<string, unknown>),
              rowFormStatusField: 'rowStatus',
              rowAcceptedFormStatuses: [7],
            },
          },
        };
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', [
          { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Exempt', rowStatus: 5 },
        ]);
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: exemptConfig });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
      });

      it('leaves a ULB with no row at all governed by defaultWhenNoRow, unaffected by the FORM_STATUS check', async () => {
        mockCollection('xvifc_unspent_state_form_rows', []);
        const doc = sourceFormJson({
          formId: 25,
          type: 'FC_UNSPENT_STATE',
          claimEligibility: fcUnspentRowConfigWithFormStatus,
        });

        const { perUlb } = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(perUlb.get(ulbA)).toBe('ELIGIBLE'); // defaultWhenNoRow, unchanged by this check
      });

      it('is fully config-driven — changing rowAcceptedFormStatuses changes the outcome with no code change', async () => {
        mockCollection('xvifc_unspent_state_form_rows', [
          { ulbId: new Types.ObjectId(ulbA), eligibility: true, rowStatus: 5 },
        ]);
        const doc = sourceFormJson({
          formId: 25,
          type: 'FC_UNSPENT_STATE',
          claimEligibility: fcUnspentRowConfigWithFormStatus,
        });

        const first = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });
        expect(first.perUlb.get(ulbA)).toBe('ELIGIBLE'); // 5 is in [5, 7]

        const narrowedConfig: ClaimEligibilityConfig = {
          ...fcUnspentRowConfigWithFormStatus,
          evaluator: {
            type: 'ROW_STATUS_AND_FIELDS',
            config: {
              ...(fcUnspentRowConfigWithFormStatus.evaluator.config as Record<string, unknown>),
              rowAcceptedFormStatuses: [7],
            },
          },
        };
        mockCollection('xvifc_unspent_state_form_rows', [
          { ulbId: new Types.ObjectId(ulbA), eligibility: true, rowStatus: 5 },
        ]);
        const narrowedDoc = sourceFormJson({
          formId: 25,
          type: 'FC_UNSPENT_STATE',
          claimEligibility: narrowedConfig,
        });

        const second = await service.evaluateUlbBulk(narrowedDoc, { stateId, designYearId, expectedUlbIds: [ulbA] });
        expect(second.perUlb.get(ulbA)).toBe('INELIGIBLE'); // 5 no longer in [7]
      });
    });

    describe('rowEvidenceByUlbId', () => {
      it('carries rowDocumentId/rowStatusAtEvaluation/datasetVersion:null for a dataset-versionless source (FC Unspent)', async () => {
        const rowId = new Types.ObjectId();
        const fcUnspentRowConfigWithFormStatus: ClaimEligibilityConfig = {
          ...electedBodyRowConfig,
          source: {
            rowCollection: 'xvifc_unspent_state_form_rows',
            rowFields: { ulb: 'ulbId', designYear: 'year', state: 'state', isActive: 'isActive' },
          },
          evaluator: {
            type: 'ROW_STATUS_AND_FIELDS',
            config: {
              rowStatusField: 'eligibility',
              rowEligibleValues: [true],
              defaultWhenNoRow: 'ELIGIBLE',
              rowFormStatusField: 'rowStatus',
              rowAcceptedFormStatuses: [5, 7],
            },
          },
        };
        mockCollection('xvifc_unspent_state_form_rows', [
          { _id: rowId, ulbId: new Types.ObjectId(ulbA), eligibility: true, rowStatus: 7 },
        ]);
        const doc = sourceFormJson({
          formId: 25,
          type: 'FC_UNSPENT_STATE',
          claimEligibility: fcUnspentRowConfigWithFormStatus,
        });

        const { rowEvidenceByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA],
        });

        expect(rowEvidenceByUlbId?.get(ulbA)).toEqual({
          bucket: 'ELIGIBLE',
          rowDocumentId: rowId.toString(),
          rowStatusAtEvaluation: 7,
          datasetVersion: null,
          rowValue: true,
          rowAccepted: true,
          exemptionId: null,
          exemptionStatus: null,
          exemptionKind: null,
        });
      });

      it('carries the resolved activeDatasetVersion for a dataset-versioned source (Elected Body)', async () => {
        const rowId = new Types.ObjectId();
        // mockCollection's findOne always resolves null (it only wires up find/toArray from
        // `docs`) — the parent-version lookup goes through findOne, so it needs the manual
        // byCollection wiring, same as the existing "resolves the parent form's
        // activeDatasetVersion" test above.
        byCollection['xvifc_elected_ulb_forms'] = {
          findOne: jest.fn().mockResolvedValue({ activeDatasetVersion: 4 }),
          find: jest.fn(),
        };
        mockCollection('xvifc_elected_ulb_rows', [
          { _id: rowId, ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted', rowStatus: 5 },
        ]);
        const configWithFormStatus: ClaimEligibilityConfig = {
          ...electedBodyRowConfig,
          evaluator: {
            type: 'ROW_STATUS_AND_FIELDS',
            config: {
              ...(electedBodyRowConfig.evaluator.config as Record<string, unknown>),
              rowFormStatusField: 'rowStatus',
              rowAcceptedFormStatuses: [5, 7],
            },
          },
        };
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: configWithFormStatus });

        const { rowEvidenceByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA],
        });

        expect(rowEvidenceByUlbId?.get(ulbA)).toEqual({
          bucket: 'ELIGIBLE',
          rowDocumentId: rowId.toString(),
          rowStatusAtEvaluation: 5,
          datasetVersion: 4,
          rowValue: 'Constituted',
          rowAccepted: true,
          exemptionId: null,
          exemptionStatus: null,
          exemptionKind: null,
        });
      });

      it('marks a row not yet accepted (rowAccepted false) but keeps its value for display', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', [
          { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted', rowStatus: 2 },
        ]);
        const configWithFormStatus: ClaimEligibilityConfig = {
          ...electedBodyRowConfig,
          evaluator: {
            type: 'ROW_STATUS_AND_FIELDS',
            config: {
              ...(electedBodyRowConfig.evaluator.config as Record<string, unknown>),
              rowFormStatusField: 'rowStatus',
              rowAcceptedFormStatuses: [5, 7],
            },
          },
        };
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: configWithFormStatus });

        const { perUlb, rowEvidenceByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA],
        });

        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
        expect(rowEvidenceByUlbId?.get(ulbA)).toMatchObject({ rowValue: 'Constituted', rowAccepted: false });
      });

      it('has no entry for a ULB with no row at all (defaultWhenNoRow applied — nothing to freeze)', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', []);
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: electedBodyRowConfig });

        const { rowEvidenceByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA],
        });

        expect(rowEvidenceByUlbId?.has(ulbA)).toBe(false);
      });

      it('is undefined for the FORM_STATUS-bulk (flat-document, ownerLevel: ULB) path — no row concept there', async () => {
        mockCollection('xvifc_slb_forms', [{ ulb: new Types.ObjectId(ulbA), currentFormStatus: 3 }]);
        const doc = sourceFormJson({ formId: 32, type: 'SLB', claimEligibility: slbConfig });

        const result = await service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: [ulbA] });

        expect(result.rowEvidenceByUlbId).toBeUndefined();
        expect(result.discretionaryExemptionStatusByUlbId).toEqual(new Map());
      });
    });

    describe('rowExpiry (term expiry)', () => {
      const asOf = new Date('2026-12-22T06:00:00.000Z');
      const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
      function expiryConfig(excludeEnded: boolean): ClaimEligibilityConfig {
        return {
          ...electedBodyRowConfig,
          evaluator: {
            type: 'ROW_STATUS_AND_FIELDS',
            config: {
              ...(electedBodyRowConfig.evaluator.config as Record<string, unknown>),
              rowEligibleValues: ['Constituted', '6th Schedule'],
              rowExpiry: {
                dateField: 'dateOfExpiry',
                appliesToValues: ['Constituted'],
                excludeEnded,
                flagWithin: '1w',
              },
            },
          },
        };
      }

      async function run(excludeEnded: boolean, rows: Record<string, unknown>[], ulbIds: string[]) {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', rows);
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: expiryConfig(excludeEnded) });
        return service.evaluateUlbBulk(doc, { stateId, designYearId, expectedUlbIds: ulbIds, asOf });
      }

      it('fails an ended term, keeps a flagged one eligible, and records both', async () => {
        const ulbC = new Types.ObjectId().toString();
        const { perUlb, rowEvidenceByUlbId } = await run(
          true,
          [
            { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted', dateOfExpiry: day('2026-12-20') },
            { ulbId: new Types.ObjectId(ulbB), electedBodyStatus: 'Constituted', dateOfExpiry: day('2026-12-26') },
            { ulbId: new Types.ObjectId(ulbC), electedBodyStatus: 'Constituted', dateOfExpiry: day('2030-01-01') },
          ],
          [ulbA, ulbB, ulbC],
        );

        expect(perUlb.get(ulbA)).toBe('INELIGIBLE');
        expect(perUlb.get(ulbB)).toBe('ELIGIBLE');
        expect(perUlb.get(ulbC)).toBe('ELIGIBLE');
        expect(rowEvidenceByUlbId.get(ulbA)?.expiry).toEqual({ state: 'ENDED', expiresOn: '2026-12-20', daysLeft: -2 });
        expect(rowEvidenceByUlbId.get(ulbB)?.expiry).toEqual({
          state: 'FLAGGED',
          expiresOn: '2026-12-26',
          daysLeft: 4,
        });
        expect(rowEvidenceByUlbId.get(ulbC)?.expiry?.state).toBe('OK');
      });

      it('keeps the end day itself eligible', async () => {
        const { perUlb } = await run(
          true,
          [{ ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted', dateOfExpiry: day('2026-12-22') }],
          [ulbA],
        );
        expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
      });

      it('only flags when excludeEnded is off', async () => {
        const { perUlb, rowEvidenceByUlbId } = await run(
          false,
          [{ ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted', dateOfExpiry: day('2026-12-20') }],
          [ulbA],
        );
        expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
        expect(rowEvidenceByUlbId.get(ulbA)?.expiry?.state).toBe('ENDED');
      });

      it('never checks 6th Schedule rows', async () => {
        const { perUlb, rowEvidenceByUlbId } = await run(
          true,
          [{ ulbId: new Types.ObjectId(ulbA), electedBodyStatus: '6th Schedule', dateOfExpiry: null }],
          [ulbA],
        );
        expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
        expect(rowEvidenceByUlbId.get(ulbA)?.expiry).toBeUndefined();
      });

      it('projects the date field', async () => {
        await run(true, [], [ulbA]);
        const [, options] = byCollection['xvifc_elected_ulb_rows'].find.mock.calls[0] as [
          unknown,
          { projection: Record<string, 1> },
        ];
        expect(options.projection['dateOfExpiry']).toBe(1);
      });

      it('stops checking a row past SO approval even with no review gate (rowFormStatusField) configured', async () => {
        const config = expiryConfig(true);
        const evaluatorConfig = config.evaluator.config as Record<string, unknown>;
        expect(evaluatorConfig['rowFormStatusField']).toBeUndefined();
        evaluatorConfig['rowExpiry'] = { ...(evaluatorConfig['rowExpiry'] as object), skipRowStatuses: [5, 7] };
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', [
          {
            ulbId: new Types.ObjectId(ulbA),
            electedBodyStatus: 'Constituted',
            dateOfExpiry: day('2026-12-20'),
            rowStatus: 5,
          },
          {
            ulbId: new Types.ObjectId(ulbB),
            electedBodyStatus: 'Constituted',
            dateOfExpiry: day('2026-12-20'),
            rowStatus: 13,
          },
        ]);
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: config });

        const { perUlb } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA, ulbB],
          asOf,
        });

        expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
        expect(perUlb.get(ulbB)).toBe('INELIGIBLE');
        const [, options] = byCollection['xvifc_elected_ulb_rows'].find.mock.calls[0] as [
          unknown,
          { projection: Record<string, 1> },
        ];
        expect(options.projection['rowStatus']).toBe(1);
      });

      it('leaves a source without rowExpiry unchanged', async () => {
        mockCollection('xvifc_elected_ulb_forms', [{ activeDatasetVersion: 1 }]);
        mockCollection('xvifc_elected_ulb_rows', [
          { ulbId: new Types.ObjectId(ulbA), electedBodyStatus: 'Constituted', dateOfExpiry: day('2020-01-01') },
        ]);
        const doc = sourceFormJson({ formId: 23, type: 'ELECTED_BODY', claimEligibility: electedBodyRowConfig });

        const { perUlb, rowEvidenceByUlbId } = await service.evaluateUlbBulk(doc, {
          stateId,
          designYearId,
          expectedUlbIds: [ulbA],
          asOf,
        });

        expect(perUlb.get(ulbA)).toBe('ELIGIBLE');
        expect(rowEvidenceByUlbId?.get(ulbA)?.expiry).toBeUndefined();
      });
    });
  });
});
