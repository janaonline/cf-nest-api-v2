import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { RedisService } from 'src/core/services/redis/redis.service';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { ExemptionResolverService } from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import { ExpectedUlbSetService } from 'src/module/xvi-fc/common/services/expected-ulb-set.service';
import { ClaimLetterBatch } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { ClaimLetterBatchUlb } from 'src/schemas/xvi-fc/state/claim-letter-batch-ulb.schema';
import { State } from 'src/schemas/state.schema';
import { Year } from 'src/schemas/year.schema';
import { XviFcUnspentStateForm } from 'src/schemas/xvi-fc/state/fc-unspent-state-form.schema';
import { XviFcUnspentStateFormRow } from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { XviFcSfcStatus } from 'src/schemas/xvi-fc/state/sfc-status.schema';
import { ClaimLetterEligibilityService } from '../eligibility/claim-letter-eligibility.service';
import { ClaimLetterFormJsonService } from '../form-json/claim-letter-form-json.service';
import { ClaimLetterDocumentService } from './claim-letter-document.service';
import { printedText } from '../../helpers/claim-letter-letter.helpers';
import type { ClaimLetterParagraph } from '../../types/claim-letter-document.types';
import { istDay, toIsoDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';

function q<T>(value: T) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'sort', 'skip', 'limit', 'lean']) chain[m] = jest.fn().mockReturnValue(chain);
  chain['exec'] = jest.fn().mockResolvedValue(value);
  return chain;
}

const text = (p: ClaimLetterParagraph) => p.runs.map(printedText).join('');
const placeholders = (p: ClaimLetterParagraph) => p.runs.filter((r) => r.placeholder).map((r) => r.text);

describe('ClaimLetterDocumentService', () => {
  const claimLetterId = new Types.ObjectId().toString();
  const stateOid = new Types.ObjectId();
  const yearOid = new Types.ObjectId();
  const [ulbA, ulbB, ulbC, ulbD] = [1, 2, 3, 4].map(() => new Types.ObjectId().toString());
  const stateUser: AuthUser = {
    _id: new Types.ObjectId().toString(),
    role: 'STATE',
    scope: Scope.STATE,
    accessLevel: null,
    state: String(stateOid),
  } as AuthUser;

  const radioYesNo = {
    label: 'b) transferred',
    options: [
      { label: 'Yes', id: 'yes' },
      { label: 'No', id: 'no' },
    ],
  };
  const letterQuestions = [
    { key: 'letterDate', formFieldType: 'date', label: 'Letter date' },
    { key: 'sfcAtrDate', formFieldType: 'date', label: 'ATR date' },
    { key: 'gtcTransferredInTime', formFieldType: 'radio', ...radioYesNo },
    { key: 'mohuaReferenceDate', formFieldType: 'date', label: 'MoHUA date' },
  ];

  let parent: Record<string, unknown>;
  let loadFormConfig: jest.Mock;
  let service: ClaimLetterDocumentService;
  let eligibility: { resolveUlbLevelEligibility: jest.Mock; resolveDevolutionAllocations: jest.Mock };
  let redis: { get: jest.Mock; set: jest.Mock };
  let exemptionResolver: { resolveDiscretionary: jest.Mock };
  let batchModel: { findOne: jest.Mock };
  let sfcModel: { findOne: jest.Mock };

  function criterion(
    formId: number,
    type: string,
    letterColumnLabel: string,
    evaluationLevel: 'FORM' | 'FORM_AND_ROW',
    buckets: [string, string][],
    extra: { rowEvidence?: [string, Record<string, unknown>][]; exemptions?: [string, number][] } = {},
  ) {
    return {
      formId,
      type,
      label: letterColumnLabel,
      letterColumnLabel,
      displayOrder: formId,
      evaluationLevel,
      buckets: new Map(buckets),
      rowEvidence: new Map(extra.rowEvidence ?? []),
      discretionaryExemptions: new Map(extra.exemptions ?? []),
    };
  }

  const row = (rowValue: string, rowAccepted: boolean | null) => ({
    bucket: rowAccepted === false ? 'INELIGIBLE' : 'ELIGIBLE',
    rowDocumentId: new Types.ObjectId().toString(),
    rowStatusAtEvaluation: 7,
    datasetVersion: 1,
    rowValue,
    rowAccepted,
    exemptionStatus: null,
  });

  beforeEach(async () => {
    parent = {
      _id: new Types.ObjectId(claimLetterId),
      state: stateOid,
      year: yearOid,
      installment: 1,
      batchNumber: 2,
      revision: 3,
      currentFormStatus: 2,
      letterDetails: {
        departmentName: 'Urban Development Department',
        departmentAddress: 'Block 4,\nCapital Road',
        letterNo: 'UD/1',
        letterDate: '2026-11-05T00:00:00.000Z',
        gtcTransferredInTime: 'no',
        gtcPenalInterestDetails: 'Not applicable',
        sfcAtrDate: '2026-03-14T00:00:00.000Z',
      },
    };
    loadFormConfig = jest.fn().mockResolvedValue({ letterQuestions });
    batchModel = { findOne: jest.fn(() => q(parent)) };
    sfcModel = { findOne: jest.fn(() => q({ data: { whichAwardPeriod: '6th SFC', awardPeriod: '2026-2031' } })) };
    redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(undefined) };
    exemptionResolver = { resolveDiscretionary: jest.fn().mockResolvedValue(null) };
    eligibility = {
      resolveUlbLevelEligibility: jest.fn().mockResolvedValue({
        perUlbEligible: new Map([
          [ulbA, true],
          [ulbB, true],
          [ulbC, false],
          [ulbD, true],
        ]),
        perCriterion: [
          criterion(
            1,
            'ELECTED_BODY',
            'Election Status',
            'FORM_AND_ROW',
            [
              [ulbA, 'ELIGIBLE'],
              [ulbB, 'ELIGIBLE'],
              [ulbC, 'INELIGIBLE'],
              [ulbD, 'EXEMPTED'],
            ],
            {
              rowEvidence: [
                [ulbA, row('6th Schedule', true)],
                [ulbB, row('Constituted', true)],
                [ulbC, row('Constituted', false)],
              ],
            },
          ),
          criterion(
            3,
            'UPLOAD_CONFIG_AUDITED',
            'Audited Accounts submitted',
            'FORM',
            [
              [ulbA, 'ELIGIBLE'],
              [ulbB, 'EXEMPTED'],
              [ulbC, 'ELIGIBLE'],
              [ulbD, 'ELIGIBLE'],
            ],
            { exemptions: [[ulbB, 5]] },
          ),
          criterion(5, 'SLB', '28 SLB published', 'FORM', [
            [ulbA, 'ELIGIBLE'],
            [ulbB, 'ELIGIBLE'],
            [ulbC, 'INELIGIBLE'],
            [ulbD, 'ELIGIBLE'],
          ]),
          criterion(
            7,
            'FC_UNSPENT_STATE',
            '14th FC & previous FC unspent balance',
            'FORM_AND_ROW',
            [
              [ulbA, 'ELIGIBLE'],
              [ulbB, 'ELIGIBLE'],
              [ulbC, 'INELIGIBLE'],
              [ulbD, 'ELIGIBLE'],
            ],
            { exemptions: [[ulbB, 7]] },
          ),
        ],
      }),
      resolveDevolutionAllocations: jest.fn().mockResolvedValue(
        new Map([
          [ulbA, { allocatedAmount: 123456789 }],
          [ulbB, { allocatedAmount: 4567891 }],
        ]),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClaimLetterDocumentService,
        { provide: ClaimLetterEligibilityService, useValue: eligibility },
        {
          provide: ExpectedUlbSetService,
          useValue: {
            resolve: jest.fn().mockResolvedValue([
              { ulbId: ulbD, name: 'ULB D' },
              { ulbId: ulbC, name: 'ULB C' },
              { ulbId: ulbB, name: 'ULB B' },
              { ulbId: ulbA, name: 'ULB A' },
            ]),
          },
        },
        { provide: ClaimLetterFormJsonService, useValue: { loadFormConfig } },
        { provide: RedisService, useValue: redis },
        { provide: ExemptionResolverService, useValue: exemptionResolver },
        { provide: ConfigService, useValue: { get: () => 'test' } },
        { provide: getModelToken(ClaimLetterBatch.name), useValue: batchModel },
        {
          provide: getModelToken(ClaimLetterBatchUlb.name),
          useValue: {
            find: jest.fn(() =>
              q([
                { ulbId: new Types.ObjectId(ulbB), ulbSnapshot: { name: 'ULB B' }, claimedAmount: 4600000 },
                { ulbId: new Types.ObjectId(ulbA), ulbSnapshot: { name: 'ULB A' }, claimedAmount: 125000000 },
              ]),
            ),
          },
        },
        {
          provide: getModelToken(State.name),
          useValue: { findById: jest.fn(() => q({ name: 'Sample State', code: 'SS' })) },
        },
        { provide: getModelToken(Year.name), useValue: { findById: jest.fn(() => q({ year: '2026-27' })) } },
        {
          provide: getModelToken(XviFcUnspentStateForm.name),
          useValue: { findOne: jest.fn(() => q({ _id: new Types.ObjectId() })) },
        },
        {
          provide: getModelToken(XviFcUnspentStateFormRow.name),
          useValue: {
            find: jest.fn(() =>
              q([
                { ulbId: new Types.ObjectId(ulbA), unspentAmount: 325000 },
                { ulbId: new Types.ObjectId(ulbC), unspentAmount: 1850000 },
              ]),
            ),
          },
        },
        { provide: getModelToken(XviFcSfcStatus.name), useValue: sfcModel },
      ],
    }).compile();

    service = module.get(ClaimLetterDocumentService);
  });

  describe('covering letter', () => {
    it('prints -R<n> in the Ref No of a letter built after a return', async () => {
      parent['resubmissionNumber'] = 1;

      const { data } = await service.getDocument(claimLetterId, stateUser);

      expect(data!.refNo).toBe('CL/SS/2026-27/1-2-R1');
      expect(data!.resubmissionNumber).toBe(1);
      expect(text(data!.letter.refAndDate)).toBe('CF Ref No.- CL/SS/2026-27/1-2-R1\nDate: 05 Nov 2026');
    });

    it('fills the State-entered slots, formats dates and option labels, and keeps the ref number', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      const letter = data!.letter;

      expect(data!.refNo).toBe('CL/SS/2026-27/1-2');
      expect(text(letter.letterhead)).toBe(
        'GOVERNMENT OF SAMPLE STATE\nUrban Development Department\nBlock 4,\nCapital Road\nEmail - <Email>',
      );
      expect(placeholders(letter.letterhead)).toEqual(['<Email>']);
      expect(text(letter.letterNo)).toBe('Letter No.: UD/1');
      expect(text(letter.refAndDate)).toBe('CF Ref No.- CL/SS/2026-27/1-2\nDate: 05 Nov 2026');
      expect(data!.resubmissionNumber).toBe(0);
      expect(text(letter.references[1])).toBe(
        'Ministry of Housing and Urban Affairs letter/guidelines, if applicable.',
      );
      expect(text(letter.signature)).toBe(
        '<Signature>\n<Name of Authorised Officer>\n<Designation>\nGovernment of Sample State',
      );
    });

    it('prints the MoHUA reference date when given', async () => {
      (parent['letterDetails'] as Record<string, unknown>)['mohuaReferenceDate'] = '2026-09-18T00:00:00.000Z';
      const { data } = await service.getDocument(claimLetterId, stateUser);
      expect(text(data!.letter.references[1])).toBe(
        'Ministry of Housing and Urban Affairs letter/guidelines dated 18 Sep 2026, if applicable.',
      );
    });

    it('tags every letter-detail slot with its key, filled or blank, for the inline editor', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      const letter = data!.letter;
      const paragraphs = [
        letter.letterhead,
        letter.letterNo,
        letter.refAndDate,
        ...letter.references,
        ...letter.compliance.flatMap((row) => row.status),
        letter.signature,
      ];
      const fields = paragraphs.flatMap((p) => p.runs.filter((r) => r.field).map((r) => r.field));

      expect(fields).toEqual([
        'departmentName',
        'departmentAddress',
        'departmentEmail',
        'letterNo',
        'letterDate',
        'mohuaReferenceDate',
        'gtcTransferredInTime',
        'gtcPenalInterestDetails',
        'sfcAtrDate',
        'officerName',
        'officerDesignation',
      ]);
      expect(letter.references[1].runs.find((r) => r.field)).toEqual({
        text: '',
        field: 'mohuaReferenceDate',
        lead: ' dated ',
      });
    });

    it('opens the body in the first person, on behalf of the State', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      expect(text(data!.letter.body[0])).toMatch(
        /^I am directed on behalf of the State to submit herewith the claim of the Government of /,
      );
    });

    it('builds the claim amount in lakh and words from the batch claims', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      expect(text(data!.letter.body[1])).toContain('₹1,296.00 lakh (Rupees Twelve Crore Ninety-Six Lakh only)');
      expect(text(data!.letter.closing[1])).toContain('₹1,296.00 lakh for FY 2026-27');
    });

    it('rows A and B use the letter details and the SFC form as stored', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      const [rowA, rowB] = data!.letter.compliance;

      expect(rowA.status.map(text)).toEqual([
        'a) GTC of the 2nd installment of FY 2025-26 submitted by the State.',
        'b) No',
        'c) Not applicable',
      ]);
      expect(text(rowB.status[0])).toBe(
        'The State has constituted its Sixth State Finance Commission (SFC) and submitted the Action Taken Report ' +
          '(ATR) on its recommendations, dated 14 Mar 2026. ' +
          'The recommendations of the SFC are applicable for the period FY 2026-31.',
      );
    });

    describe("row A a) with the State's last claim configured", () => {
      const FIXED = 'a) GTC of the 2nd installment of FY 2025-26 submitted by the State.';
      const rowAa = async () =>
        (await service.getDocument(claimLetterId, stateUser)).data!.letter.compliance[0].status[0];
      const select = (gtcInstallment: string, gtcYear: string) =>
        Object.assign(parent['letterDetails'] as object, { gtcInstallment, gtcYear });

      beforeEach(() =>
        loadFormConfig.mockResolvedValue({
          letterQuestions: [
            ...letterQuestions,
            { key: 'gtcInstallment', formFieldType: 'select', label: 'Installment', options: ['1st', '2nd'] },
            { key: 'gtcYear', formFieldType: 'select', label: 'Financial year', options: ['2022-23', '2025-26'] },
          ],
        }),
      );

      it('a draft has two blank slots, then prints what the State selected', async () => {
        const blank = await rowAa();
        expect(text(blank)).toBe('a) GTC of the <1st/2nd> installment of FY <YYYY-YY> submitted by the State.');
        expect(blank.runs.flatMap((r) => (r.field ? [[r.field, r.placeholder]] : []))).toEqual([
          ['gtcInstallment', true],
          ['gtcYear', true],
        ]);

        select('1st', '2022-23');
        const filled = await rowAa();
        expect(text(filled)).toBe('a) GTC of the 1st installment of FY 2022-23 submitted by the State.');
        expect(placeholders(filled)).toEqual([]);
      });

      it('a letter submitted without a selection, or for installment 2, keeps the fixed text', async () => {
        parent['currentFormStatus'] = 15;
        expect(await rowAa()).toEqual({ runs: [{ text: FIXED }] });

        parent['currentFormStatus'] = 2;
        parent['installment'] = 2;
        expect(text(await rowAa())).toBe('a) GTC of the 1st installment of FY 2026-27 submitted by the State.');
      });

      it('a submitted letter keeps its selection, even after the questions leave the config', async () => {
        parent['currentFormStatus'] = 5;
        select('2nd', '2022-23');
        loadFormConfig.mockResolvedValue({ letterQuestions });
        expect(text(await rowAa())).toBe('a) GTC of the 2nd installment of FY 2022-23 submitted by the State.');
      });
    });

    it('row B prints the Entire State SFC exemption, with no SFC details or ATR date, while it counts', async () => {
      const entry = (currentFormStatus: number) => ({
        requestId: new Types.ObjectId(),
        currentFormStatus,
        decidedAt: null,
        mohuaRemarks: null,
      });
      exemptionResolver.resolveDiscretionary.mockResolvedValue(entry(5));
      const underReview = (await service.getDocument(claimLetterId, stateUser)).data!.letter.compliance[1];
      expect(underReview.status.map(text)).toEqual([
        'The State has requested exemption from this condition; the request is under MoHUA review.',
      ]);
      expect(underReview.status[0].runs.some((r) => r.field || r.placeholder)).toBe(false);
      expect(exemptionResolver.resolveDiscretionary).toHaveBeenCalledWith(
        null,
        expect.any(Types.ObjectId),
        22,
        expect.any(Types.ObjectId),
      );

      exemptionResolver.resolveDiscretionary.mockResolvedValue(entry(7));
      const approved = (await service.getDocument(claimLetterId, stateUser)).data!.letter.compliance[1];
      expect(approved.status.map(text)).toEqual(['The State has been exempted from this condition by MoHUA.']);

      exemptionResolver.resolveDiscretionary.mockResolvedValue(entry(6));
      const rejected = (await service.getDocument(claimLetterId, stateUser)).data!.letter.compliance[1];
      expect(text(rejected.status[0])).toMatch(/^The State has constituted its Sixth State Finance Commission \(SFC\)/);
    });

    it('row B shows placeholders when the SFC form has no values', async () => {
      sfcModel.findOne.mockReturnValue(q(null));
      const { data } = await service.getDocument(claimLetterId, stateUser);
      expect(placeholders(data!.letter.compliance[1].status[0])).toEqual([
        '<nth State Finance Commission (SFC)>',
        '<award period>',
      ]);
      expect(data!.letter.compliance[1].status[0].runs.filter((r) => r.placeholder).map((r) => r.hint)).toEqual([
        'Comes from the SFC form',
        'Comes from the SFC form',
      ]);
    });
  });

  describe('rows C-K', () => {
    it('count this proposal over the State total, with Not applicable for disabled criteria', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      const byKey = Object.fromEntries(data!.letter.compliance.map((r) => [r.key, r.status.map(text)]));

      expect(byKey['C.']).toEqual([
        '2 out of 4 (50%)',
        '',
        'Out of the total 2 ULBs in this proposal, 1 ULB falls within areas covered under the Sixth Schedule of the Constitution and is exempt from this condition.',
      ]);
      expect(byKey['D.']).toEqual(['2 out of 4 (50%)']);
      expect(byKey['E.']).toEqual(['Not applicable']);
      expect(byKey['G.']).toEqual(['1 out of 4 (25%)']);
      expect(byKey['H.']).toEqual(['2 out of 4 (50%)']);
      expect(byKey['J.']).toEqual(['1 out of 4 (25%).', '(The list of ineligible ULBs is enclosed for record.)']);
      expect(byKey['K.']).toEqual(['2 out of 4 (50%).', '(The list of eligible ULBs is enclosed for reference.)']);
      const conditions = Object.fromEntries(data!.letter.compliance.map((r) => [r.key, r.condition.map(text)]));
      expect(conditions['J.']).toEqual(['Total number of ineligible ULBs']);
      expect(conditions['K.']).toEqual(['Resultant total number of eligible ULBs in the proposal']);
      expect(data!.counts).toMatchObject({ stateUlbTotal: 4, proposalUlbs: 2, ineligibleStateWide: 1 });
    });

    it('row J prints Nil without the list line when no ULB is ineligible', async () => {
      const result = (await eligibility.resolveUlbLevelEligibility()) as { perUlbEligible: Map<string, boolean> };
      result.perUlbEligible.set(ulbC, true);
      eligibility.resolveUlbLevelEligibility.mockResolvedValue(result);

      const { data } = await service.getDocument(claimLetterId, stateUser);
      const rowJ = data!.letter.compliance.find((r) => r.key === 'J.')!;
      expect(rowJ.status.map(text)).toEqual(['Nil']);
      expect(data!.annexure.lists[1].total).toBe(0);
    });
  });

  describe('annexure', () => {
    it('orders columns by criterion with the unit on amount headers', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      expect(data!.annexure.columns).toEqual([
        { header: 'S. No.', kind: 'serial' },
        { header: 'ULB Name', kind: 'name' },
        { header: 'Election Status', kind: 'value' },
        { header: 'Audited Accounts submitted', kind: 'yesNo' },
        { header: '28 SLB published', kind: 'yesNo' },
        { header: '14th FC & previous FC unspent balance (₹ lakh)', kind: 'amount' },
        { header: 'Tied grant Allocation (₹ lakh)', kind: 'amount' },
        { header: 'Untied grant allocation (₹ lakh)', kind: 'amount' },
      ]);
    });

    it('notes above the eligible list that other eligible ULBs may come in later claims', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      expect(data!.annexure.lists[0]).toMatchObject({
        key: 'ELIGIBLE',
        subheading:
          'The table below lists eligible ULBs included in the current claim batch. ' +
          'Other eligible ULBs may be included in other claim letters.',
      });
    });

    it('notes above the lists when they were generated, the same time the letter stamps', async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      expect(data!.asOn).toMatch(/^\d{2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}$/);
      expect(data!.annexure.note.runs.map((run) => run.text).join('')).toBe(
        `The Lists of Eligible and Ineligible ULBs were generated on ${data!.asOn}. ` +
          "A ULB's eligibility may have changed since.",
      );
    });

    it('lists this proposal A-Z and State-wide ineligible ULBs with the cell rules applied', async () => {
      const eligible = await service.getDocumentUlbs(claimLetterId, 'ELIGIBLE', 1, stateUser);
      const ineligible = await service.getDocumentUlbs(claimLetterId, 'INELIGIBLE', 1, stateUser);

      expect(eligible.data!.map((r) => r.cells)).toEqual([
        ['1', 'ULB A', '6th Schedule', 'Yes', 'Yes', '3.25', '617.28', '617.28'],
        ['2', 'ULB B', 'Constituted', 'Exemption requested', 'Yes', 'Nil (Exempted)', '22.84', '22.84'],
      ]);
      expect(ineligible.data!.map((r) => r.cells)).toEqual([
        ['1', 'ULB C', 'Constituted (pending review)', 'Yes', 'No', '18.50', '-', '-'],
      ]);
      expect(ineligible.meta).toEqual({ page: 1, limit: 20, total: 1 });
    });

    it("ends each list with the Tied / Untied totals of that table's rows only", async () => {
      const { data } = await service.getDocument(claimLetterId, stateUser);
      const [eligible, ineligible] = data!.annexure.lists;

      // ULB A 617.28 + ULB B 22.84; ULB C (ineligible) has no allocation, so its table has none to add.
      expect(eligible.totalCells).toEqual(['', 'Total', '', '', '', '', '640.12', '640.12']);
      expect(ineligible.totalCells).toEqual(['', 'Total', '', '', '', '', '-', '-']);
    });

    it('totals the exact allocations, rounded once, not the rounded rows', async () => {
      eligibility.resolveDevolutionAllocations.mockResolvedValue(
        new Map([
          [ulbA, { allocatedAmount: 1000 }],
          [ulbB, { allocatedAmount: 1000 }],
        ]),
      );

      const { data } = await service.getDocument(claimLetterId, stateUser);
      const rows = await service.getDocumentUlbs(claimLetterId, 'ELIGIBLE', 1, stateUser);

      // Each row prints 0.005 lakh as 0.01, but the two together are 0.01 lakh, not 0.02.
      expect(rows.data!.map((r) => r.cells.slice(-1)[0])).toEqual(['0.01', '0.01']);
      expect(data!.annexure.lists[0].totalCells.slice(-2)).toEqual(['0.01', '0.01']);
    });

    describe('preview cache', () => {
      const base = `claimLetterDocument:test:${claimLetterId}:3:${toIsoDay(istDay())}`;
      let store: Map<string, string>;

      beforeEach(() => {
        store = new Map();
        redis.set.mockImplementation((key: string, value: string) => {
          store.set(key, value);
          return Promise.resolve();
        });
        redis.get.mockImplementation((key: string) => Promise.resolve(store.get(key) ?? null));
      });

      const keysRead = () => (redis.get.mock.calls as [string][]).map(([key]) => key);

      it('stores the meta and the row chunks for the revision, the chunks outliving the meta', async () => {
        await service.getDocument(claimLetterId, stateUser);

        expect((redis.set.mock.calls as [string, string, number][]).map(([key, , ttl]) => [key, ttl])).toEqual([
          [`${base}:ELIGIBLE:0`, 330],
          [`${base}:INELIGIBLE:0`, 330],
          [`${base}:meta`, 300],
        ]);
        expect(JSON.parse(store.get(`${base}:meta`)!)).not.toHaveProperty('rowsByList');
      });

      it('answers a warm page from the meta and one chunk, without evaluating again', async () => {
        await service.getDocument(claimLetterId, stateUser);
        eligibility.resolveUlbLevelEligibility.mockClear();
        redis.get.mockClear();

        const page = await service.getDocumentUlbs(claimLetterId, 'ELIGIBLE', 1, stateUser);

        expect(eligibility.resolveUlbLevelEligibility).not.toHaveBeenCalled();
        expect(keysRead()).toEqual([`${base}:meta`, `${base}:ELIGIBLE:0`]);
        expect(page.data).toHaveLength(2);
        expect(page.meta).toEqual({ page: 1, limit: 20, total: 2 });
      });

      it('opens the letter from the meta alone on a warm cache', async () => {
        await service.getDocument(claimLetterId, stateUser);
        redis.get.mockClear();

        await service.getDocument(claimLetterId, stateUser);

        expect(keysRead()).toEqual([`${base}:meta`]);
      });

      it('finds a page inside its chunk, and returns an empty page past the end', async () => {
        const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ cells: [String(from + i)] }));
        const firstCells = (data: { cells: string[] }[] | undefined) => data!.map((r) => r.cells[0]);
        store.set(`${base}:meta`, JSON.stringify({ lists: [{ key: 'INELIGIBLE', total: 250 }] }));
        store.set(`${base}:INELIGIBLE:0`, JSON.stringify(rows(1, 100)));
        store.set(`${base}:INELIGIBLE:1`, JSON.stringify(rows(101, 100)));
        store.set(`${base}:INELIGIBLE:2`, JSON.stringify(rows(201, 50)));

        const page3 = await service.getDocumentUlbs(claimLetterId, 'INELIGIBLE', 3, stateUser);
        const page6 = await service.getDocumentUlbs(claimLetterId, 'INELIGIBLE', 6, stateUser);
        const page14 = await service.getDocumentUlbs(claimLetterId, 'INELIGIBLE', 14, stateUser);

        expect(firstCells(page3.data)).toEqual(firstCells(rows(41, 20)));
        expect(firstCells(page6.data)).toEqual(firstCells(rows(101, 20)));
        expect(page14.data).toEqual([]);
        expect(page14.meta).toEqual({ page: 14, limit: 20, total: 250 });
        expect(eligibility.resolveUlbLevelEligibility).not.toHaveBeenCalled();
      });

      it('shares one build between concurrent first requests', async () => {
        await service.getDocument(claimLetterId, stateUser);
        const callsPerBuild = eligibility.resolveUlbLevelEligibility.mock.calls.length;
        store.clear();
        eligibility.resolveUlbLevelEligibility.mockClear();

        await Promise.all([
          service.getDocument(claimLetterId, stateUser),
          service.getDocumentUlbs(claimLetterId, 'ELIGIBLE', 1, stateUser),
          service.getDocumentUlbs(claimLetterId, 'INELIGIBLE', 1, stateUser),
        ]);

        expect(eligibility.resolveUlbLevelEligibility).toHaveBeenCalledTimes(callsPerBuild);
      });
    });

    it('buildFullDocument always evaluates fresh and carries every row', async () => {
      redis.get.mockResolvedValue('{"stale":true}');
      const full = await service.buildFullDocument(parent as never);

      expect(redis.get).not.toHaveBeenCalled();
      expect(full.rowsByList.ELIGIBLE).toHaveLength(2);
      expect(full.rowsByList.INELIGIBLE).toHaveLength(1);
    });
  });

  describe('access', () => {
    it('404s for an unknown or non-READY claim letter', async () => {
      batchModel.findOne.mockReturnValue(q(null));
      await expect(service.getDocument(claimLetterId, stateUser)).rejects.toThrow(NotFoundException);
    });

    it("serves a letter whatever the State's other letters are doing (ADR 0009)", async () => {
      await expect(service.loadParent(claimLetterId, stateUser)).resolves.toMatchObject({ _id: parent['_id'] });
    });

    it('refuses an abandoned batch', async () => {
      batchModel.findOne.mockReturnValue(q({ ...parent, isAbandoned: true }));
      await expect(service.getDocument(claimLetterId, stateUser)).rejects.toThrow('This claim batch was discarded.');
      await expect(service.loadParent(claimLetterId, stateUser)).rejects.toThrow(ConflictException);
    });

    it("forbids another State's user", async () => {
      const other = { ...stateUser, state: new Types.ObjectId().toString() } as AuthUser;
      await expect(service.getDocument(claimLetterId, other)).rejects.toThrow(ForbiddenException);
    });
  });
});
