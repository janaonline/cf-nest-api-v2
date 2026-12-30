import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope, UserRole } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { ExemptionResolverService } from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import { FileInfoNormalizerService } from 'src/module/xvi-fc/common/services/file-info-normalizer.service';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { Year } from 'src/schemas/year.schema';
import {
  REASON_FIELD_KEY_STATE,
  REASON_FIELD_KEY_ULB,
  XviFcEligibilityExemption,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import { XviFcEligibilityExemptionFormLog } from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption-form-log.schema';
import { XviFcAnnualAccount } from 'src/schemas/xvi-fc/annual-account.schema';
import { XviFcSfcStatus } from 'src/schemas/xvi-fc/state/sfc-status.schema';
import { ElectedUrbanLocalBodiesForm } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import { ElectedUrbanLocalBodiesRow } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { XviFcDur } from 'src/schemas/xvi-fc/dur.schema';
import { SlbForm } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { XviFcBankAccount } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import { XviFcUnspentStateFormRow } from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { RequestExemptionService } from './request-exemption.service';
import { SaveRequestExemptionDto } from './dto/save-request-exemption.dto';
import { RequestExemptionFormJsonConfigService } from './services/form-json/request-exemption-form-json.service';

const REASON_OPTIONS_FIXTURE = [
  { id: 23, label: 'Election / ULB constitution status' },
  { id: 30, label: 'Audited Financial Statement' },
  { id: 31, label: 'Provisional Financial Statement' },
  { id: 36, label: 'Detailed Utilisation Report' },
  { id: 25, label: 'Unspent balance' },
  { id: 32, label: 'Service Level Benchmarks' },
  { id: 33, label: 'PFMS' },
];

const STATE_REASON_OPTIONS_FIXTURE = [{ id: 22, label: 'Non-fulfilment of State Finance Commission requirements' }];

/** `loadReasonOptions` is called once per field key (`REASON_FIELD_KEY_ULB` /
 *  `REASON_FIELD_KEY_STATE`) in every method that reads it — a plain `mockResolvedValue` can't
 *  distinguish which key was asked for, so the default mock branches on the (real) 2nd argument.
 *  Individual tests override one branch via `mockImplementation` when they need to. */
function defaultLoadReasonOptionsImpl(
  ulbOptions: typeof REASON_OPTIONS_FIXTURE = REASON_OPTIONS_FIXTURE,
  stateOptions: typeof STATE_REASON_OPTIONS_FIXTURE = STATE_REASON_OPTIONS_FIXTURE,
) {
  return (_yearId: string, fieldKey: string) =>
    Promise.resolve(fieldKey === REASON_FIELD_KEY_STATE ? stateOptions : ulbOptions);
}

const REQUEST_EXEMPTION_FIELDS_FIXTURE = [
  { fieldTypes: ['RE_MAIN_FORM_FIELDS'], formFieldType: 'autocomplete', key: 'ulb', label: 'ULB' },
  {
    fieldTypes: ['RE_MAIN_FORM_FIELDS'],
    formFieldType: 'select',
    key: 'reasonForExemption',
    label: 'Reason for Exemption',
    options: REASON_OPTIONS_FIXTURE.map((o) => ({ id: String(o.id), label: o.label })),
  },
  {
    fieldTypes: ['RE_MAIN_FORM_FIELDS'],
    formFieldType: 'textarea',
    key: 'supportingDetails',
    label: 'Supporting Details',
  },
  { fieldTypes: ['RE_MAIN_FORM_FIELDS'], formFieldType: 'file', key: 'supportingFile', label: 'Supporting Document' },
];

function q<T>(value: T) {
  return {
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(value),
  };
}

/** Chainable mock for `.find(...).sort(...).lean().exec()` (the `list` query) - no skip/limit at
 *  the Mongo level, since pagination happens after flattening, in memory. */
function findChain<T>(value: T) {
  return {
    sort: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(value),
  };
}

/**
 * The service reads every selected ULB in one `find({ <key>: { $in } })`. This answers that query from
 * a per-ULB `findOne` mock (called once per id, with that id in place of `$in`), so each test can
 * still describe one ULB's document, and its `findOne` assertions still hold.
 */
function findViaFindOne(findOne: jest.Mock, key: 'ulb' | 'ulbId') {
  return jest.fn().mockImplementation((filter: Record<string, unknown>, projection?: unknown) => {
    const exec = async () => {
      const ids = (filter[key] as { $in?: unknown[] } | undefined)?.$in;
      if (!ids) {
        const one = await (findOne(filter, projection) as { exec: () => Promise<unknown> }).exec();
        return one ? [one] : [];
      }
      const docs = await Promise.all(
        ids.map(async (id) => {
          const doc = (await (
            findOne({ ...filter, [key]: id }, projection) as { exec: () => Promise<unknown> }
          ).exec()) as Record<string, unknown> | null;
          return doc ? { ...doc, [key]: id } : null;
        }),
      );
      return docs.filter((doc) => doc !== null);
    };
    return {
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockImplementation(exec),
    };
  });
}

function makeSession() {
  return {
    startTransaction: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    abortTransaction: jest.fn().mockResolvedValue(undefined),
    endSession: jest.fn().mockResolvedValue(undefined),
  };
}

const stateOid = new Types.ObjectId();
const yearOid = new Types.ObjectId();
const ulbOid = new Types.ObjectId();

const stateReviewer: AuthUser = {
  _id: new Types.ObjectId().toString(),
  role: 'state-reviewer',
  scope: Scope.STATE,
  state: stateOid,
  xviFcSubrole: 'reviewer',
} as unknown as AuthUser;

const otherStateUser: AuthUser = {
  _id: new Types.ObjectId().toString(),
  role: 'state-reviewer',
  scope: Scope.STATE,
  state: new Types.ObjectId(),
  xviFcSubrole: 'reviewer',
} as unknown as AuthUser;

const adminUser: AuthUser = {
  _id: new Types.ObjectId().toString(),
  role: UserRole.ADMIN,
  scope: Scope.ADMIN,
} as unknown as AuthUser;

const validData = {
  exemptionFor: 'ULB' as const,
  ulb: ulbOid.toString(),
  reasonForExemption: [23, 30],
  supportingDetails: 'The ULB has no elected body yet.',
};

const validStateData = {
  exemptionFor: 'STATE' as const,
  reasonForExemptionState: [22],
  supportingDetails: 'The state needs more time for its SFC award period.',
};

/** A plain `data[]` entry fixture, matching what `.lean()` would return. */
function entry(overrides: Record<string, unknown> = {}) {
  return {
    formId: 23,
    currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
    supportingDetails: 'Existing details',
    supportingFile: null,
    submittedBy: new Types.ObjectId(),
    submittedAt: new Date('2026-01-01T00:00:00.000Z'),
    decidedBy: null,
    decidedAt: null,
    mohuaRemarks: null,
    ...overrides,
  };
}

describe('RequestExemptionService', () => {
  let service: RequestExemptionService;
  let model: { findOne: jest.Mock; findOneAndUpdate: jest.Mock; create: jest.Mock; find: jest.Mock };
  let formLogModel: { insertMany: jest.Mock };
  let stateModel: { findById: jest.Mock };
  let ulbModel: { find: jest.Mock; countDocuments: jest.Mock };
  let annualAccountModel: { find: jest.Mock };
  let sfcStatusModel: { findOne: jest.Mock };
  let electedBodyFormModel: { findOne: jest.Mock };
  let electedBodyRowModel: { findOne: jest.Mock; find: jest.Mock };
  let durModel: { findOne: jest.Mock; find: jest.Mock };
  let slbModel: { findOne: jest.Mock; find: jest.Mock };
  let bankAccountModel: { findOne: jest.Mock; find: jest.Mock };
  let unspentRowModel: { findOne: jest.Mock; find: jest.Mock };
  let fileInfoNormalizer: { normalizeInboundFileInfo: jest.Mock };
  let formJsonConfig: { loadFields: jest.Mock; loadReasonOptions: jest.Mock };
  let formJsonService: { findActiveByDesignYearAndFormId: jest.Mock };
  let ulbEligibilityService: { getEligibleUlbFilter: jest.Mock };
  let yearModel: { findById: jest.Mock };
  let exemptionResolver: { resolveBulk: jest.Mock };
  let connection: { startSession: jest.Mock };
  let session: ReturnType<typeof makeSession>;

  beforeEach(async () => {
    session = makeSession();
    model = {
      findOne: jest.fn().mockReturnValue(q(null)),
      findOneAndUpdate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({}) }),
      create: jest.fn(),
      find: jest.fn(),
    };
    // The per-ULB path reads existing documents with one `find`; `list()` tests override `find` directly.
    model.find.mockImplementation(findViaFindOne(model.findOne, 'ulb'));
    formLogModel = {
      insertMany: jest.fn().mockResolvedValue([]),
    };
    stateModel = {
      findById: jest.fn().mockReturnValue(q({ name: 'Test State' })),
    };
    // countDocuments() reports every requested ULB as eligible by default. The dedicated describe
    // block below overrides this to exercise the guard's blocking path.
    ulbModel = {
      find: jest.fn().mockReturnValue(q([])),
      countDocuments: jest
        .fn()
        .mockImplementation((filter: { _id: { $in: unknown[] } }) => Promise.resolve(filter._id.$in.length)),
    };
    // Empty by default - no existing Annual Accounts section documents means every formId 30/31
    // reason is eligible (no-document = NOT_STARTED-equivalent). Individual tests override this to
    // exercise assertTargetFormsEligible's blocking path.
    annualAccountModel = {
      find: jest.fn().mockReturnValue(findChain([])),
    };
    // No document by default - no existing SFC Status document means formId 22 is eligible
    // (no-document = NOT_STARTED-equivalent). Individual tests override this to exercise
    // assertTargetStateFormsEligible's blocking path.
    sfcStatusModel = {
      findOne: jest.fn().mockReturnValue(q(null)),
    };
    // No Elected Body form doc by default - nothing uploaded yet means every formId 23 reason is
    // eligible (nothing to check). Individual tests override this to exercise
    // assertElectedBodyRowNotAlreadyEligible's blocking path.
    electedBodyFormModel = {
      findOne: jest.fn().mockReturnValue(q(null)),
    };
    electedBodyRowModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn() };
    electedBodyRowModel.find = findViaFindOne(electedBodyRowModel.findOne, 'ulbId');
    // No DUR / SLB / PFMS document by default: not started, so eligible.
    durModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn() };
    slbModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn() };
    bankAccountModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn() };
    for (const m of [durModel, slbModel, bankAccountModel]) m.find = findViaFindOne(m.findOne, 'ulb');
    // An ineligible FC Unspent row by default (the real use case for an exemption).
    unspentRowModel = { findOne: jest.fn().mockReturnValue(q({ eligibility: false })), find: jest.fn() };
    unspentRowModel.find = findViaFindOne(unspentRowModel.findOne, 'ulbId');
    fileInfoNormalizer = {
      normalizeInboundFileInfo: jest.fn().mockReturnValue({ file: null, errors: [] }),
    };
    formJsonConfig = {
      loadFields: jest.fn().mockResolvedValue(REQUEST_EXEMPTION_FIELDS_FIXTURE),
      loadReasonOptions: jest.fn().mockImplementation(defaultLoadReasonOptionsImpl()),
    };
    formJsonService = {
      findActiveByDesignYearAndFormId: jest.fn().mockResolvedValue({
        claimEligibility: { evaluator: { config: { rowEligibleValues: ['Constituted', '6th Schedule'] } } },
      }),
    };
    connection = {
      startSession: jest.fn().mockResolvedValue(session),
    };
    ulbEligibilityService = {
      getEligibleUlbFilter: jest
        .fn()
        .mockImplementation((stateId: string) =>
          Promise.resolve({ state: new Types.ObjectId(stateId), isActive: true }),
        ),
    };

    yearModel = { findById: jest.fn().mockReturnValue(q({ _id: yearOid, year: '2026-27' })) };
    // No automatic exemption by default; the dedicated describe block below overrides this.
    exemptionResolver = { resolveBulk: jest.fn().mockResolvedValue(new Map()) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RequestExemptionService,
        { provide: getModelToken(XviFcEligibilityExemption.name), useValue: model },
        { provide: getModelToken(XviFcEligibilityExemptionFormLog.name), useValue: formLogModel },
        { provide: getModelToken(State.name), useValue: stateModel },
        { provide: getModelToken(Ulb.name), useValue: ulbModel },
        { provide: getModelToken(XviFcAnnualAccount.name), useValue: annualAccountModel },
        { provide: getModelToken(XviFcSfcStatus.name), useValue: sfcStatusModel },
        { provide: getModelToken(ElectedUrbanLocalBodiesForm.name), useValue: electedBodyFormModel },
        { provide: getModelToken(ElectedUrbanLocalBodiesRow.name), useValue: electedBodyRowModel },
        { provide: getModelToken(XviFcDur.name), useValue: durModel },
        { provide: getModelToken(SlbForm.name), useValue: slbModel },
        { provide: getModelToken(XviFcBankAccount.name), useValue: bankAccountModel },
        { provide: getModelToken(XviFcUnspentStateFormRow.name), useValue: unspentRowModel },
        { provide: getConnectionToken(), useValue: connection },
        { provide: FileInfoNormalizerService, useValue: fileInfoNormalizer },
        { provide: RequestExemptionFormJsonConfigService, useValue: formJsonConfig },
        { provide: FormJsonService, useValue: formJsonService },
        { provide: UlbEligibilityService, useValue: ulbEligibilityService },
        { provide: getModelToken(Year.name), useValue: yearModel },
        { provide: ExemptionResolverService, useValue: exemptionResolver },
      ],
    }).compile();

    service = module.get(RequestExemptionService);
  });

  const makeDto = (overrides: Partial<SaveRequestExemptionDto> = {}): SaveRequestExemptionDto =>
    ({
      stateId: stateOid.toString(),
      yearId: yearOid.toString(),
      data: validData,
      ...overrides,
    }) as SaveRequestExemptionDto;

  describe('getForm', () => {
    it('returns the field config, permissions, and resolved stateName for a state user with access', async () => {
      const result = await service.getForm(stateOid.toString(), yearOid.toString(), stateReviewer);

      expect(result.data?.fields.length).toBeGreaterThan(0);
      expect(result.data?.permissions).toEqual({ canView: true, canEdit: true, canFinalSubmit: true });
      expect(result.data?.stateName).toBe('Test State');
    });

    it('rejects a state user requesting a different state', async () => {
      await expect(service.getForm(stateOid.toString(), yearOid.toString(), otherStateUser)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows ADMIN regardless of state', async () => {
      const result = await service.getForm(stateOid.toString(), yearOid.toString(), adminUser);
      expect(result.data?.permissions.canEdit).toBe(true);
    });
  });

  describe('getReasonOptions', () => {
    it("returns the union of this year's ULB and whole-state reason options for a state user with access", async () => {
      const result = await service.getReasonOptions(stateOid.toString(), yearOid.toString(), stateReviewer);
      expect(result.data).toEqual([...REASON_OPTIONS_FIXTURE, ...STATE_REASON_OPTIONS_FIXTURE]);
    });

    it('rejects a state user requesting a different state', async () => {
      await expect(service.getReasonOptions(stateOid.toString(), yearOid.toString(), otherStateUser)).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('finalSubmit', () => {
    it('requires ulb, reasonForExemption, and supportingDetails', async () => {
      await expect(service.finalSubmit(makeDto({ data: {} }), stateReviewer, '127.0.0.1', 'jest')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects an invalid reasonForExemption id', async () => {
      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [22] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects SFC (formId 22) specifically, alongside any other id outside {23,30,31}', async () => {
      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [22, 23] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('validates reasonForExemption against whatever loadReasonOptions returns for the year, not a fixed set', async () => {
      // This year's formjson no longer offers formId 23 - a formerly-valid id must now be rejected.
      formJsonConfig.loadReasonOptions.mockImplementation(
        defaultLoadReasonOptionsImpl([
          { id: 30, label: 'Audited Financial Statement' },
          { id: 31, label: 'Provisional Financial Statement' },
        ]),
      );

      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [23] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts a brand-new reason formId once this year’s formjson offers it', async () => {
      formJsonConfig.loadReasonOptions.mockImplementation(
        defaultLoadReasonOptionsImpl([...REASON_OPTIONS_FIXTURE, { id: 99, label: 'A brand new next-year reason' }]),
      );
      model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [99] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).resolves.toBeDefined();
    });

    it('enforces supportingDetails length bounds', async () => {
      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, supportingDetails: 'no' } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('allows final-submit without a supportingFile (it stays optional even at final-submit)', async () => {
      model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

      await expect(service.finalSubmit(makeDto(), stateReviewer, '127.0.0.1', 'jest')).resolves.toBeDefined();
    });

    it('creates a new document with one data[] entry per formId when the ULB has no prior request this year', async () => {
      model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

      const result = await service.finalSubmit(makeDto(), stateReviewer, '127.0.0.1', 'jest');

      expect(model.create).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            state: stateOid,
            year: yearOid,
            ulb: ulbOid,
            data: [
              expect.objectContaining({ formId: 23, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }),
              expect.objectContaining({ formId: 30, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }),
            ],
          }),
        ],
        { session },
      );
      expect(formLogModel.insertMany).toHaveBeenCalledWith(
        [
          expect.objectContaining({ formId: 23, action: 'SUBMITTED', actorStage: 'STATE' }),
          expect.objectContaining({ formId: 30, action: 'SUBMITTED', actorStage: 'STATE' }),
        ],
        { session },
      );
      expect(session.commitTransaction).toHaveBeenCalled();
      expect(result.data?.currentFormStatus).toBe(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
    });

    it('wholesale-replaces a RETURNED_BY_MOHUA entry in place when the same formId is resubmitted, clearing decision fields', async () => {
      const requestOid = new Types.ObjectId();
      const existingEntry = entry({
        formId: 23,
        currentFormStatus: FORM_STATUS.RETURNED_BY_MOHUA,
        decidedBy: new Types.ObjectId(),
        decidedAt: new Date('2026-02-01T00:00:00.000Z'),
        mohuaRemarks: 'Please attach the election notice.',
      });
      const existingUpdatedAt = new Date('2026-01-15T00:00:00.000Z');
      model.findOne.mockReturnValue(
        q({
          _id: requestOid,
          state: stateOid,
          year: yearOid,
          ulb: ulbOid,
          data: [existingEntry],
          updatedAt: existingUpdatedAt,
        }),
      );

      const result = await service.finalSubmit(
        makeDto({ data: { ...validData, reasonForExemption: [23] } }),
        stateReviewer,
        '127.0.0.1',
        'jest',
      );

      expect(model.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: requestOid, updatedAt: existingUpdatedAt },
        {
          $set: {
            data: [
              expect.objectContaining({
                formId: 23,
                currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
                decidedBy: null,
                decidedAt: null,
                mohuaRemarks: null,
              }),
            ],
            updatedBy: expect.any(Types.ObjectId) as Types.ObjectId,
          },
        },
        { session },
      );
      expect(model.create).not.toHaveBeenCalled();
      expect(result.data?.currentFormStatus).toBe(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
    });

    it('allows a second, non-overlapping formId onto the same ULB+year document, preserving the existing entry untouched', async () => {
      const requestOid = new Types.ObjectId();
      const existingEntry = entry({ formId: 23 });
      const existingUpdatedAt = new Date('2026-01-15T00:00:00.000Z');
      model.findOne.mockReturnValue(
        q({
          _id: requestOid,
          state: stateOid,
          year: yearOid,
          ulb: ulbOid,
          data: [existingEntry],
          updatedAt: existingUpdatedAt,
        }),
      );

      await service.finalSubmit(
        makeDto({ data: { ...validData, reasonForExemption: [30] } }),
        stateReviewer,
        '127.0.0.1',
        'jest',
      );

      expect(model.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: requestOid, updatedAt: existingUpdatedAt },
        {
          $set: {
            data: [
              existingEntry,
              expect.objectContaining({ formId: 30, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }),
            ],
            updatedBy: expect.any(Types.ObjectId) as Types.ObjectId,
          },
        },
        { session },
      );
    });

    it('blocks resubmitting a formId that already has an entry still under MoHUA review', async () => {
      const requestOid = new Types.ObjectId();
      model.findOne.mockReturnValue(
        q({
          _id: requestOid,
          state: stateOid,
          year: yearOid,
          ulb: ulbOid,
          data: [entry({ formId: 23, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA })],
        }),
      );

      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [23] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(ConflictException);
      expect(model.findOneAndUpdate).not.toHaveBeenCalled();
      expect(model.create).not.toHaveBeenCalled();
    });

    it('blocks resubmitting a formId that has already been approved', async () => {
      const requestOid = new Types.ObjectId();
      model.findOne.mockReturnValue(
        q({
          _id: requestOid,
          state: stateOid,
          year: yearOid,
          ulb: ulbOid,
          data: [entry({ formId: 23, currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA })],
        }),
      );

      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [23] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('blocks (409) filing for a formId whose target Annual Accounts section already has real progress', async () => {
      annualAccountModel.find.mockReturnValue(
        findChain([{ ulb: ulbOid, sectionType: 'audited', form_status_id: FORM_STATUS.UNDER_REVIEW_BY_STATE }]),
      );

      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [30] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(ConflictException);
      expect(model.findOneAndUpdate).not.toHaveBeenCalled();
      expect(model.create).not.toHaveBeenCalled();
    });

    it('allows filing for formId 30/31 when the target section has no document yet (NOT_STARTED-equivalent)', async () => {
      annualAccountModel.find.mockReturnValue(findChain([]));
      model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

      await service.finalSubmit(
        makeDto({ data: { ...validData, reasonForExemption: [30] } }),
        stateReviewer,
        '127.0.0.1',
        'jest',
      );

      expect(model.create).toHaveBeenCalled();
    });

    it('allows filing for formId 30/31 when the target section is still ULB-editable (e.g. IN_PROGRESS)', async () => {
      annualAccountModel.find.mockReturnValue(
        findChain([{ ulb: ulbOid, sectionType: 'audited', form_status_id: FORM_STATUS.IN_PROGRESS }]),
      );
      model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

      await service.finalSubmit(
        makeDto({ data: { ...validData, reasonForExemption: [30] } }),
        stateReviewer,
        '127.0.0.1',
        'jest',
      );

      expect(model.create).toHaveBeenCalled();
    });

    it('never checks Annual Accounts at all for formId 23 (Elected Body is checked separately, by row eligibility)', async () => {
      model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

      await service.finalSubmit(
        makeDto({ data: { ...validData, reasonForExemption: [23] } }),
        stateReviewer,
        '127.0.0.1',
        'jest',
      );

      expect(annualAccountModel.find).not.toHaveBeenCalled();
    });

    describe('new per-ULB reasons: DUR (36), SLB (32), PFMS (33)', () => {
      const submit = (reasonForExemption: number[]) =>
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

      it.each([
        ['DUR', 36, () => durModel],
        ['SLB', 32, () => slbModel],
        ['PFMS', 33, () => bankAccountModel],
      ])('blocks (409) %s once the ULB has submitted it', async (_name, formId, getModel) => {
        getModel().findOne.mockReturnValue(q({ currentFormStatus: FORM_STATUS.APPROVED_BY_STATE }));

        await expect(submit([formId])).rejects.toThrow(/real progress/);
        expect(model.create).not.toHaveBeenCalled();
      });

      it.each([
        ['DUR', 36, () => durModel],
        ['SLB', 32, () => slbModel],
        ['PFMS', 33, () => bankAccountModel],
      ])('allows %s while the form is not started or still editable', async (_name, formId, getModel) => {
        getModel().findOne.mockReturnValue(q({ currentFormStatus: FORM_STATUS.RETURNED_BY_STATE }));
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(submit([formId])).resolves.toBeDefined();
        expect(model.create).toHaveBeenCalled();
      });

      it('reads DUR by the year, SLB by year and form type, and PFMS by ULB alone (one record for all years)', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await submit([36, 32, 33]);

        expect(durModel.findOne).toHaveBeenCalledWith({ ulb: ulbOid, design_year: yearOid }, expect.anything());
        expect(slbModel.findOne).toHaveBeenCalledWith(
          { ulb: ulbOid, year: yearOid, formType: 'SLB', isDeleted: false },
          expect.anything(),
        );
        expect(bankAccountModel.findOne).toHaveBeenCalledWith({ ulb: ulbOid }, expect.anything());
      });

      it('names an automatic new-ULB exemption plainly instead of "Exempted"', async () => {
        durModel.findOne.mockReturnValue(q({ currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED }));

        await expect(submit([36])).rejects.toThrow(/already exempted automatically as a new ULB/);
      });

      it('does not read the DUR / SLB / PFMS forms for other reasons', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await submit([30]);

        expect(durModel.findOne).not.toHaveBeenCalled();
        expect(slbModel.findOne).not.toHaveBeenCalled();
        expect(bankAccountModel.findOne).not.toHaveBeenCalled();
      });
    });

    describe('forms a new ULB is already automatically exempt from', () => {
      const submit = (reasonForExemption: number[], ulb: unknown = ulbOid.toString()) =>
        service.finalSubmit(
          makeDto({ data: { ...validData, ulb, reasonForExemption } as never }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );
      const automatic = (formId: number, ...ulbs: Types.ObjectId[]) =>
        exemptionResolver.resolveBulk.mockImplementation((_ulbs: unknown, _year: unknown, id: number) =>
          Promise.resolve(
            new Map(id === formId ? ulbs.map((ulb) => [String(ulb), { exempted: true, source: 'AUTOMATIC' }]) : []),
          ),
        );
      const audited = (statusId: number) =>
        annualAccountModel.find.mockReturnValue(
          findChain([{ ulb: ulbOid, sectionType: 'audited', form_status_id: statusId }]),
        );

      it.each([
        ['before its exempt form record exists', null],
        ['once its exempt form record exists', FORM_STATUS.EXEMPTED_ACKNOWLEDGED],
      ])('refuses (409) the request %s', async (_name, statusId) => {
        automatic(30, ulbOid);
        if (statusId !== null) audited(statusId);

        const error = await submit([30]).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toBe(
          'This ULB is already exempt as a new ULB from: Audited Financial Statement. No request is needed. ' +
            'Remove this reason and submit again.',
        );
        expect(connection.startSession).not.toHaveBeenCalled();
      });

      it('names only the automatic reason when another selected reason is not', async () => {
        automatic(30, ulbOid);

        const error = await submit([30, 31]).catch((e: unknown) => e);

        expect((error as ConflictException).message).toContain('Audited Financial Statement');
        expect((error as ConflictException).message).not.toContain('Provisional Financial Statement');
      });

      it('allows a reason that is not automatic for the ULB', async () => {
        automatic(30, ulbOid);
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(submit([31])).resolves.toBeDefined();
      });

      it('allows the request when the ULB has its own data in progress, which the claim check judges instead', async () => {
        automatic(30, ulbOid);
        audited(FORM_STATUS.IN_PROGRESS);
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(submit([30])).resolves.toBeDefined();
      });

      it('names the ULB when only one of several is automatically exempt', async () => {
        const other = new Types.ObjectId();
        automatic(36, ulbOid);
        ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Pakyong Nagar Panchayat' }]));

        const error = await submit([36], [ulbOid.toString(), other.toString()]).catch((e: unknown) => e);

        expect((error as ConflictException).message).toContain('1 of 2 selected ULBs');
        expect((error as ConflictException).message).toContain('Pakyong Nagar Panchayat: This ULB is already exempt');
        expect(model.create).not.toHaveBeenCalled();
      });

      it('is not checked for a whole-state request', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(makeDto({ data: validStateData as never }), stateReviewer, '127.0.0.1', 'jest');

        expect(exemptionResolver.resolveBulk).not.toHaveBeenCalled();
      });

      describe('Elected Body and FC Unspent, which have a row per ULB instead of a form record', () => {
        const electedBodyRow = (row: Record<string, unknown> | null) => {
          electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
          electedBodyRowModel.findOne.mockReturnValue(q(row));
        };
        const claimConfig = (config: Record<string, unknown>) =>
          formJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
            claimEligibility: { evaluator: { config } },
          });

        it.each([
          ['is "Not Constituted"', { electedBodyStatus: 'Not Constituted' }],
          ['has no value yet', {}],
          [
            'is "Constituted" but its term has ended',
            { electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2020-01-01T00:00:00.000Z') },
          ],
        ])(
          'allows the Elected Body request when the row %s, which the claim check judges instead',
          async (_name, row) => {
            automatic(23, ulbOid);
            electedBodyRow(row);
            claimConfig({
              rowEligibleValues: ['Constituted', '6th Schedule'],
              rowExpiry: { dateField: 'dateOfExpiry', appliesToValues: ['Constituted'], excludeEnded: true },
            });
            model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

            await expect(submit([23])).resolves.toBeDefined();
          },
        );

        it.each([
          ['nothing is uploaded yet', false],
          ['the upload has no row for the ULB', true],
        ])('refuses (409) the Elected Body request when %s', async (_name, hasUpload) => {
          automatic(23, ulbOid);
          if (hasUpload) electedBodyRow(null);

          await expect(submit([23])).rejects.toThrow(
            'This ULB is already exempt as a new ULB from: Election / ULB constitution status.',
          );
        });

        it('says the ULB already meets the requirement when its row is Constituted', async () => {
          automatic(23, ulbOid);
          electedBodyRow({ electedBodyStatus: 'Constituted' });

          await expect(submit([23])).rejects.toThrow(`This ULB's Elected Body status is already "Constituted"`);
        });

        it('judges each selected ULB on its own row', async () => {
          const other = new Types.ObjectId();
          automatic(23, ulbOid, other);
          electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
          electedBodyRowModel.findOne.mockImplementation((filter: { ulbId: Types.ObjectId }) =>
            q(filter.ulbId.equals(ulbOid) ? { electedBodyStatus: 'Not Constituted' } : null),
          );
          ulbModel.find.mockReturnValue(
            q([
              { _id: ulbOid, name: 'Pakyong Nagar Panchayat' },
              { _id: other, name: 'Soreng Nagar Panchayat' },
            ]),
          );

          const error = await submit([23], [ulbOid.toString(), other.toString()]).catch((e: unknown) => e);

          expect((error as ConflictException).message).toContain('1 of 2 selected ULBs');
          expect((error as ConflictException).message).toContain('Soreng Nagar Panchayat: This ULB is already exempt');
          expect((error as ConflictException).message).not.toContain('Pakyong');
        });

        it('allows the FC Unspent request when the ULB has an unspent balance row, and refuses it without one', async () => {
          automatic(25, ulbOid);
          claimConfig({ rowStatusField: 'eligibility', rowEligibleValues: [true], defaultWhenNoRow: 'ELIGIBLE' });
          model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

          await expect(submit([25])).resolves.toBeDefined();

          unspentRowModel.findOne.mockReturnValue(q(null));
          await expect(submit([25])).rejects.toThrow('This ULB is already exempt as a new ULB from:');
        });
      });
    });

    describe("Unspent balance (25), checked by the ULB's row like Elected Body", () => {
      const submit = () =>
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [25] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

      beforeEach(() => {
        formJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
          claimEligibility: {
            evaluator: {
              config: { rowStatusField: 'eligibility', rowEligibleValues: [true], defaultWhenNoRow: 'ELIGIBLE' },
            },
          },
        });
      });

      it('allows filing when the ULB has an ineligible (unspent balance) row', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(submit()).resolves.toBeDefined();
        expect(unspentRowModel.find).toHaveBeenCalledWith(
          { state: stateOid, year: yearOid, ulbId: { $in: [ulbOid] }, isActive: true },
          { ulbId: 1, eligibility: 1 },
        );
      });

      it('blocks (409) when the ULB has no row: it already meets the condition', async () => {
        unspentRowModel.findOne.mockReturnValue(q(null));

        await expect(submit()).rejects.toThrow(/no unspent balance/);
      });

      it('blocks (409) when the row is already eligible, reading rowEligibleValues live', async () => {
        unspentRowModel.findOne.mockReturnValue(q({ eligibility: true }));

        await expect(submit()).rejects.toThrow(ConflictException);
        expect(formJsonService.findActiveByDesignYearAndFormId).toHaveBeenCalledWith(yearOid.toString(), 25);
      });
    });

    describe('ULB grant-cycle eligibility and state ownership (Cantonment Board / cross-state exclusion)', () => {
      it("checks the named ULB against the caller's state eligibility filter before filing", async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(makeDto(), stateReviewer, '127.0.0.1', 'jest');

        expect(ulbEligibilityService.getEligibleUlbFilter).toHaveBeenCalledWith(stateOid.toString(), 'XVIFC');
        expect(ulbModel.countDocuments).toHaveBeenCalledWith(
          expect.objectContaining({ state: stateOid, isActive: true, _id: { $in: [ulbOid] } }),
        );
      });

      it('rejects (409, naming it) a Cantonment Board or inactive ULB of this state', async () => {
        ulbModel.countDocuments.mockResolvedValue(0);
        // First the eligible ULBs (none), then this state's ULBs among those named.
        ulbModel.find.mockReturnValueOnce(q([])).mockReturnValueOnce(q([{ _id: ulbOid, name: 'Ambala Cantt' }]));

        const error = await service.finalSubmit(makeDto(), stateReviewer, '127.0.0.1', 'jest').catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain('not eligible for XVI-FC grants: Ambala Cantt');
        expect(ulbModel.find).toHaveBeenCalledWith({ _id: { $in: [ulbOid] }, state: stateOid }, { name: 1 });
        expect(model.create).not.toHaveBeenCalled();
      });

      it("rejects filing for a ULB that's eligible but belongs to another state", async () => {
        // getEligibleUlbFilter is state-scoped, so a cross-state ulb never matches it, and it isn't
        // among this state's ULBs either (ulbModel.find answers [] by default): an access violation.
        ulbModel.countDocuments.mockResolvedValue(0);

        await expect(service.finalSubmit(makeDto(), stateReviewer, '127.0.0.1', 'jest')).rejects.toThrow(
          ForbiddenException,
        );
        expect(model.create).not.toHaveBeenCalled();
      });

      it('skips the check entirely on the whole-state branch (no ulb to check)', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest');

        expect(ulbModel.countDocuments).not.toHaveBeenCalled();
      });
    });

    describe('target row eligibility (formId 23 / Elected Body)', () => {
      it('allows filing when no Elected Body form document exists yet (nothing uploaded)', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).resolves.toBeDefined();
        expect(electedBodyRowModel.findOne).not.toHaveBeenCalled();
      });

      it('allows filing when the ULB has no row in the active dataset', async () => {
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q(null));
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).resolves.toBeDefined();
      });

      it('allows filing when the ULB’s row is already "Not Constituted" (ineligible - the real use case)', async () => {
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: 'Not Constituted' }));
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).resolves.toBeDefined();
      });

      it('blocks (409) filing when the ULB’s row is already "Constituted" (already eligible - nothing to excuse)', async () => {
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: 'Constituted' }));

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).rejects.toThrow(ConflictException);
      });

      it('allows filing for a "Constituted" row whose term has ended (rowExpiry)', async () => {
        formJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
          claimEligibility: {
            evaluator: {
              config: {
                rowEligibleValues: ['Constituted', '6th Schedule'],
                rowExpiry: { dateField: 'dateOfExpiry', appliesToValues: ['Constituted'], excludeEnded: true },
              },
            },
          },
        });
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(
          q({ electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2020-01-01T00:00:00.000Z') }),
        );
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).resolves.toBeDefined();
        expect(electedBodyRowModel.findOne).toHaveBeenCalledWith(expect.anything(), {
          ulbId: 1,
          electedBodyStatus: 1,
          rowStatus: 1,
          dateOfExpiry: 1,
        });
      });

      it('blocks (409) filing for an ended "Constituted" row the SO already approved (skipRowStatuses)', async () => {
        formJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
          claimEligibility: {
            evaluator: {
              config: {
                rowEligibleValues: ['Constituted', '6th Schedule'],
                rowExpiry: { dateField: 'dateOfExpiry', appliesToValues: ['Constituted'], excludeEnded: true },
              },
            },
          },
        });
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(
          q({ electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2020-01-01T00:00:00.000Z'), rowStatus: 5 }),
        );

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).rejects.toThrow(ConflictException);
      });

      it('blocks (409) filing when the ULB’s row is already "6th Schedule" (already eligible)', async () => {
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: '6th Schedule' }));

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).rejects.toThrow(ConflictException);
      });

      it('reads rowEligibleValues live from the Elected Body formjson, not a hardcoded list', async () => {
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: 'Some Future Value' }));
        // This year's config treats a custom value as eligible - the check must follow it with no
        // code change.
        formJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
          claimEligibility: { evaluator: { config: { rowEligibleValues: ['Some Future Value'] } } },
        });

        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validData, reasonForExemption: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).rejects.toThrow(ConflictException);
      });

      it('does not check Elected Body row eligibility at all when formId 23 is not among the submitted reasons', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [30] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

        expect(electedBodyFormModel.findOne).not.toHaveBeenCalled();
      });
    });

    it('rejects a state user submitting a request under another state', async () => {
      await expect(service.finalSubmit(makeDto(), otherStateUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('aborts the transaction and rethrows if the write fails', async () => {
      model.create.mockRejectedValue(new Error('mongo exploded'));

      await expect(service.finalSubmit(makeDto(), stateReviewer, '127.0.0.1', 'jest')).rejects.toThrow(
        'mongo exploded',
      );
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
      expect(session.endSession).toHaveBeenCalled();
    });

    it('defaults exemptionFor to ULB when the field is absent entirely (rollout-sequencing default)', async () => {
      model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);
      const { exemptionFor: _omit, ...dataWithoutExemptionFor } = validData;

      await service.finalSubmit(makeDto({ data: dataWithoutExemptionFor }), stateReviewer, '127.0.0.1', 'jest');

      expect(model.create).toHaveBeenCalledWith([expect.objectContaining({ ulb: ulbOid })], { session });
    });

    describe('whole-state branch (exemptionFor: STATE)', () => {
      it('requires reasonForExemptionState, not reasonForExemption', async () => {
        const { reasonForExemptionState: _omit, ...missingReason } = validStateData;
        await expect(
          service.finalSubmit(makeDto({ data: missingReason }), stateReviewer, '127.0.0.1', 'jest'),
        ).rejects.toThrow(BadRequestException);
      });

      it('succeeds with valid whole-state data', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);
        await expect(
          service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest'),
        ).resolves.toBeDefined();
      });

      it('rejects a ULB-only formId (e.g. 23) submitted under reasonForExemptionState', async () => {
        await expect(
          service.finalSubmit(
            makeDto({ data: { ...validStateData, reasonForExemptionState: [23] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          ),
        ).rejects.toThrow(BadRequestException);
      });

      it('ignores any client-sent ulb and creates a document with ulb: null', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(
          makeDto({ data: { ...validStateData, ulb: ulbOid.toString() } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

        expect(model.findOne).toHaveBeenCalledWith(
          { state: stateOid, year: yearOid, ulb: null },
          { state: 1, year: 1, ulb: 1, data: 1, updatedAt: 1 },
        );
        expect(model.create).toHaveBeenCalledWith(
          [expect.objectContaining({ state: stateOid, year: yearOid, ulb: null })],
          { session },
        );
      });

      it('merges a second whole-state reason into the same document rather than creating a duplicate', async () => {
        const requestOid = new Types.ObjectId();
        const existingEntry = entry({ formId: 22 });
        const existingUpdatedAt = new Date('2026-01-15T00:00:00.000Z');
        model.findOne.mockReturnValue(
          q({
            _id: requestOid,
            state: stateOid,
            year: yearOid,
            ulb: null,
            data: [existingEntry],
            updatedAt: existingUpdatedAt,
          }),
        );
        formJsonConfig.loadReasonOptions.mockImplementation(
          defaultLoadReasonOptionsImpl(REASON_OPTIONS_FIXTURE, [
            ...STATE_REASON_OPTIONS_FIXTURE,
            { id: 40, label: 'A second whole-state reason' },
          ]),
        );

        await service.finalSubmit(
          makeDto({ data: { ...validStateData, reasonForExemptionState: [40] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

        expect(model.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: requestOid, updatedAt: existingUpdatedAt },
          {
            $set: {
              data: [existingEntry, expect.objectContaining({ formId: 40 })],
              updatedBy: expect.any(Types.ObjectId) as Types.ObjectId,
            },
          },
          { session },
        );
        expect(model.create).not.toHaveBeenCalled();
      });

      it('blocks resubmitting a whole-state formId still under MoHUA review, with a state-worded message', async () => {
        const requestOid = new Types.ObjectId();
        model.findOne.mockReturnValue(
          q({
            _id: requestOid,
            state: stateOid,
            year: yearOid,
            ulb: null,
            data: [entry({ formId: 22, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA })],
          }),
        );

        await expect(
          service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest'),
        ).rejects.toThrow(/^This state already has a request for/);
      });

      it('allows resubmitting a whole-state formId that was previously rejected', async () => {
        const requestOid = new Types.ObjectId();
        model.findOne.mockReturnValue(
          q({
            _id: requestOid,
            state: stateOid,
            year: yearOid,
            ulb: null,
            data: [entry({ formId: 22, currentFormStatus: FORM_STATUS.RETURNED_BY_MOHUA })],
          }),
        );

        await service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest');

        expect(model.findOneAndUpdate).toHaveBeenCalled();
      });

      it('never checks Annual Accounts eligibility for the whole-state branch', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest');

        expect(annualAccountModel.find).not.toHaveBeenCalled();
      });

      describe('target state form eligibility (formId 22 / SFC Status)', () => {
        it('allows filing when no SFC Status document exists yet (NOT_STARTED-equivalent)', async () => {
          model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

          await service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest');

          expect(sfcStatusModel.findOne).toHaveBeenCalledWith(
            { state: stateOid, year: yearOid, formType: 'SFC_STATUS', isDeleted: false },
            { currentFormStatus: 1 },
          );
          expect(model.create).toHaveBeenCalled();
        });

        it.each([FORM_STATUS.NOT_STARTED, FORM_STATUS.IN_PROGRESS, FORM_STATUS.RETURNED_BY_MOHUA])(
          'allows filing when SFC Status is in an editable status (%i)',
          async (statusId) => {
            sfcStatusModel.findOne.mockReturnValue(q({ currentFormStatus: statusId }));
            model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

            await expect(
              service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest'),
            ).resolves.toBeDefined();
          },
        );

        it.each([
          FORM_STATUS.UNDER_REVIEW_BY_STATE,
          FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
          FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
        ])('blocks filing when SFC Status already has real progress (%i)', async (statusId) => {
          sfcStatusModel.findOne.mockReturnValue(q({ currentFormStatus: statusId }));

          await expect(
            service.finalSubmit(makeDto({ data: validStateData }), stateReviewer, '127.0.0.1', 'jest'),
          ).rejects.toThrow(/This state already has real progress on/);
          expect(model.create).not.toHaveBeenCalled();
        });

        it('does not check SFC Status eligibility for a whole-state reason with no real target form mapped', async () => {
          formJsonConfig.loadReasonOptions.mockImplementation(
            defaultLoadReasonOptionsImpl(REASON_OPTIONS_FIXTURE, [
              ...STATE_REASON_OPTIONS_FIXTURE,
              { id: 40, label: 'A second whole-state reason with no real target form' },
            ]),
          );
          model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

          await service.finalSubmit(
            makeDto({ data: { ...validStateData, reasonForExemptionState: [40] } }),
            stateReviewer,
            '127.0.0.1',
            'jest',
          );

          expect(sfcStatusModel.findOne).not.toHaveBeenCalled();
        });
      });
    });

    it('blocks with ConflictException when the document changed since it was read (race with another writer)', async () => {
      const requestOid = new Types.ObjectId();
      model.findOne.mockReturnValue(
        q({
          _id: requestOid,
          state: stateOid,
          year: yearOid,
          ulb: ulbOid,
          data: [entry({ formId: 30 })],
          updatedAt: new Date('2026-01-15T00:00:00.000Z'),
        }),
      );
      model.findOneAndUpdate.mockReturnValue({ exec: jest.fn().mockResolvedValue(null) });

      await expect(
        service.finalSubmit(
          makeDto({ data: { ...validData, reasonForExemption: [23] } }),
          stateReviewer,
          '127.0.0.1',
          'jest',
        ),
      ).rejects.toThrow(ConflictException);
      expect(formLogModel.insertMany).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('blocks with ConflictException, not a raw error, when two first-time submissions for the same ULB race on create', async () => {
      model.create.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

      await expect(service.finalSubmit(makeDto(), stateReviewer, '127.0.0.1', 'jest')).rejects.toThrow(
        ConflictException,
      );
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    describe('several ULBs in one submission', () => {
      const ulbA = new Types.ObjectId();
      const ulbB = new Types.ObjectId();
      const ulbC = new Types.ObjectId();
      const multiDto = (ulbs: unknown, reasons: number[] = [36, 32]) =>
        makeDto({ data: { ...validData, ulb: ulbs, reasonForExemption: reasons } as never });

      it('writes one document per ULB in one transaction, sharing a batchId across entries and log rows', async () => {
        const createdIds = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
        createdIds.forEach((id) => model.create.mockResolvedValueOnce([{ _id: id }]));

        const result = await service.finalSubmit(
          multiDto([ulbA.toString(), ulbB.toString(), ulbC.toString()]),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

        expect(connection.startSession).toHaveBeenCalledTimes(1);
        expect(model.create).toHaveBeenCalledTimes(3);
        [ulbA, ulbB, ulbC].forEach((ulb, i) =>
          expect(model.create).toHaveBeenNthCalledWith(
            i + 1,
            [
              expect.objectContaining({
                ulb,
                data: [expect.objectContaining({ formId: 36 }), expect.objectContaining({ formId: 32 })],
              }),
            ],
            { session },
          ),
        );

        const batchId = result.data?.batchId;
        expect(batchId).toEqual(expect.any(String));
        const createdEntries = model.create.mock.calls.flatMap(
          (call: [{ data: { batchId: Types.ObjectId }[] }[]]) => call[0][0].data,
        );
        expect(createdEntries.every((e) => String(e.batchId) === batchId)).toBe(true);

        const [[logRows]] = formLogModel.insertMany.mock.calls as [[{ batchId: Types.ObjectId }[]]];
        expect(logRows).toHaveLength(6); // 3 ULBs x 2 reasons
        expect(logRows.every((row) => String(row.batchId) === batchId)).toBe(true);
        expect(result.data?.requestIds).toEqual(createdIds.map(String));
        expect(result.data?._id).toBe(String(createdIds[0]));
        expect(session.commitTransaction).toHaveBeenCalledTimes(1);
      });

      it('updates a ULB that already has a document and creates the others, in the same transaction', async () => {
        const existingId = new Types.ObjectId();
        const existingUpdatedAt = new Date('2026-01-15T00:00:00.000Z');
        model.findOne.mockImplementation((filter: { ulb: Types.ObjectId | null }) =>
          q(
            String(filter.ulb) === String(ulbA)
              ? {
                  _id: existingId,
                  state: stateOid,
                  year: yearOid,
                  ulb: ulbA,
                  data: [entry({ formId: 23 })],
                  updatedAt: existingUpdatedAt,
                }
              : null,
          ),
        );
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(multiDto([ulbA.toString(), ulbB.toString()]), stateReviewer, '127.0.0.1', 'jest');

        expect(model.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: existingId, updatedAt: existingUpdatedAt },
          {
            $set: {
              data: [
                expect.objectContaining({ formId: 23 }),
                expect.objectContaining({ formId: 36 }),
                expect.objectContaining({ formId: 32 }),
              ],
              updatedBy: new Types.ObjectId(stateReviewer._id),
            },
          },
          { session },
        );
        expect(model.create).toHaveBeenCalledTimes(1);
        expect(model.create).toHaveBeenCalledWith([expect.objectContaining({ ulb: ulbB })], { session });
      });

      it('drops a ULB selected twice', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(
          multiDto([ulbA.toString(), ulbA.toString(), ulbB.toString()]),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

        expect(model.create).toHaveBeenCalledTimes(2);
      });

      it(`rejects more than ${50} ULBs with a field error`, async () => {
        const tooMany = Array.from({ length: 51 }, () => new Types.ObjectId().toString());

        await expect(service.finalSubmit(multiDto(tooMany), stateReviewer, '127.0.0.1', 'jest')).rejects.toThrow(
          BadRequestException,
        );
        expect(connection.startSession).not.toHaveBeenCalled();
      });

      it('saves nothing when one ULB is blocked, and names that ULB and the reason in one 409', async () => {
        // ulbB has already submitted its DUR; ulbA and ulbC are fine.
        durModel.findOne.mockImplementation((filter: { ulb: Types.ObjectId }) =>
          q(String(filter.ulb) === String(ulbB) ? { currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE } : null),
        );
        ulbModel.find.mockReturnValue(q([{ _id: ulbB, name: 'Beri Municipality' }]));

        const error = await service
          .finalSubmit(
            multiDto([ulbA.toString(), ulbB.toString(), ulbC.toString()]),
            stateReviewer,
            '127.0.0.1',
            'jest',
          )
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        const message = (error as ConflictException).message;
        expect(message).toContain('1 of 3 selected ULBs');
        expect(message).toContain('Beri Municipality');
        expect(message).toContain('Detailed Utilisation Report');
        expect(connection.startSession).not.toHaveBeenCalled();
        expect(model.create).not.toHaveBeenCalled();
      });

      it('lists every blocked ULB, not just the first', async () => {
        model.findOne.mockImplementation((filter: { ulb: Types.ObjectId | null }) =>
          q(
            String(filter.ulb) === String(ulbC)
              ? { _id: new Types.ObjectId(), ulb: ulbC, data: [entry({ formId: 36 })], updatedAt: new Date() }
              : null,
          ),
        );
        slbModel.findOne.mockImplementation((filter: { ulb: Types.ObjectId }) =>
          q(String(filter.ulb) === String(ulbA) ? { currentFormStatus: FORM_STATUS.APPROVED_BY_STATE } : null),
        );
        ulbModel.find.mockReturnValue(
          q([
            { _id: ulbA, name: 'Ambala' },
            { _id: ulbC, name: 'Assandh' },
          ]),
        );

        const error = await service
          .finalSubmit(
            multiDto([ulbA.toString(), ulbB.toString(), ulbC.toString()]),
            stateReviewer,
            '127.0.0.1',
            'jest',
          )
          .catch((e: unknown) => e);

        const message = (error as ConflictException).message;
        expect(message).toContain('2 of 3 selected ULBs');
        expect(message).toContain('Ambala: This ULB already has real progress on: Service Level Benchmarks');
        expect(message).toContain('Assandh: This ULB already has a request for: Detailed Utilisation Report');
        expect(model.create).not.toHaveBeenCalled();
      });

      it('rejects the whole submission (403) when any selected ULB is outside the eligible set', async () => {
        ulbModel.countDocuments.mockResolvedValue(1);

        await expect(
          service.finalSubmit(multiDto([ulbA.toString(), ulbB.toString()]), stateReviewer, '127.0.0.1', 'jest'),
        ).rejects.toThrow(ForbiddenException);
        expect(ulbModel.countDocuments).toHaveBeenCalledWith(expect.objectContaining({ _id: { $in: [ulbA, ulbB] } }));
        expect(model.create).not.toHaveBeenCalled();
      });

      it('names every inactive or excluded ULB of this state in one 409', async () => {
        ulbModel.countDocuments.mockResolvedValue(1);
        ulbModel.find.mockReturnValueOnce(q([{ _id: ulbA }])).mockReturnValueOnce(
          q([
            { _id: ulbA, name: 'Ambala' },
            { _id: ulbB, name: 'Ambala Cantt' },
          ]),
        );

        const error = await service
          .finalSubmit(multiDto([ulbA.toString(), ulbB.toString()]), stateReviewer, '127.0.0.1', 'jest')
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toContain('grants: Ambala Cantt. Remove them');
        expect(model.create).not.toHaveBeenCalled();
      });

      it('reads each form once for all selected ULBs, not once per ULB', async () => {
        model.create.mockResolvedValue([{ _id: new Types.ObjectId() }]);

        await service.finalSubmit(
          multiDto([ulbA.toString(), ulbB.toString(), ulbC.toString()], [36, 32, 33, 25]),
          stateReviewer,
          '127.0.0.1',
          'jest',
        );

        const ulbIn = { $in: [ulbA, ulbB, ulbC] };
        expect(model.find).toHaveBeenCalledTimes(1);
        for (const m of [durModel, slbModel, bankAccountModel, unspentRowModel]) {
          expect(m.find).toHaveBeenCalledTimes(1);
        }
        expect(durModel.find).toHaveBeenCalledWith(expect.objectContaining({ ulb: ulbIn }), expect.anything());
        expect(unspentRowModel.find).toHaveBeenCalledWith(expect.objectContaining({ ulbId: ulbIn }), expect.anything());
        expect(formJsonService.findActiveByDesignYearAndFormId).toHaveBeenCalledTimes(1);
      });

      it('answers a transaction write conflict (two filings at once) with 409, not 500', async () => {
        model.create
          .mockResolvedValueOnce([{ _id: new Types.ObjectId() }])
          .mockRejectedValueOnce(Object.assign(new Error('WriteConflict'), { code: 112 }));

        await expect(
          service.finalSubmit(multiDto([ulbA.toString(), ulbB.toString()]), stateReviewer, '127.0.0.1', 'jest'),
        ).rejects.toThrow(ConflictException);
        expect(session.abortTransaction).toHaveBeenCalled();
      });

      it('rolls back every ULB when one write fails mid-transaction', async () => {
        model.create
          .mockResolvedValueOnce([{ _id: new Types.ObjectId() }])
          .mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

        await expect(
          service.finalSubmit(multiDto([ulbA.toString(), ulbB.toString()]), stateReviewer, '127.0.0.1', 'jest'),
        ).rejects.toThrow(ConflictException);
        expect(session.abortTransaction).toHaveBeenCalled();
        expect(session.commitTransaction).not.toHaveBeenCalled();
        expect(formLogModel.insertMany).not.toHaveBeenCalled();
      });
    });
  });

  describe('SaveRequestExemptionDto ulb', () => {
    const toDto = (ulb: unknown) =>
      plainToInstance(SaveRequestExemptionDto, {
        stateId: stateOid.toString(),
        yearId: yearOid.toString(),
        data: { exemptionFor: 'ULB', ulb, reasonForExemption: ['36'] },
      });

    it('turns one id into a one-item list, so the single-select payload still works', async () => {
      const dto = toDto(ulbOid.toString());

      expect(dto.data.ulb).toEqual([ulbOid.toString()]);
      expect(await validate(dto, { whitelist: true })).toHaveLength(0);
    });

    it('keeps a list of ids and drops blanks', () => {
      const other = new Types.ObjectId().toString();

      expect(toDto([ulbOid.toString(), '', other]).data.ulb).toEqual([ulbOid.toString(), other]);
    });

    it('reads a blank value as not given', () => {
      expect(toDto('').data.ulb).toBeUndefined();
      expect(toDto(null).data.ulb).toBeUndefined();
    });

    it('rejects an id that is not a Mongo id', async () => {
      const errors = await validate(toDto(['not-an-id']));

      expect(JSON.stringify(errors)).toContain('ulb');
    });

    it('rejects more than 50 ids before any of them reaches the service', async () => {
      const ids = Array.from({ length: 51 }, () => new Types.ObjectId().toString());

      expect(JSON.stringify(await validate(toDto(ids)))).toContain('Select at most 50 ULBs');
      expect(await validate(toDto(ids.slice(0, 50)))).toHaveLength(0);
    });
  });

  describe('list', () => {
    it('returns each row’s batchId, and null for rows filed before it existed', async () => {
      const batchId = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([
          {
            _id: new Types.ObjectId(),
            ulb: ulbOid,
            data: [entry({ formId: 36, batchId }), entry({ formId: 23 })],
            createdAt: new Date(),
          },
        ]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra' }]));

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items.map((item) => item.batchId)).toEqual([String(batchId), null]);
    });

    it('flattens each document into one row per data[] entry, with resolved ULB names and status labels', async () => {
      const requestOid = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([
          {
            _id: requestOid,
            ulb: ulbOid,
            data: [entry({ formId: 23, submittedAt: new Date('2026-09-01T00:00:00.000Z') })],
            createdAt: new Date('2026-09-01T00:00:00.000Z'),
          },
        ]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra' }]));

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items).toEqual([
        expect.objectContaining({
          _id: `${String(requestOid)}_23`,
          requestId: String(requestOid),
          formId: 23,
          ulb: { _id: ulbOid.toString(), name: 'Agra', censusCode: null },
          reasonForExemptionLabel: 'Election / ULB constitution status',
          currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
        }),
      ]);
      expect(result.data?.total).toBe(1);
      expect(result.data?.canCreate).toBe(true);
    });

    it('labels each row from loadReasonOptions for the year, not a fixed map', async () => {
      const requestOid = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([{ _id: requestOid, ulb: ulbOid, data: [entry({ formId: 99 })], createdAt: new Date() }]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra' }]));
      formJsonConfig.loadReasonOptions.mockImplementation(
        defaultLoadReasonOptionsImpl([{ id: 99, label: 'A brand new next-year reason' }]),
      );

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items[0]?.reasonForExemptionLabel).toBe('A brand new next-year reason');
    });

    it('falls back to a generic "Reason #<id>" label when a row\'s formId is no longer offered this year', async () => {
      const requestOid = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([{ _id: requestOid, ulb: ulbOid, data: [entry({ formId: 23 })], createdAt: new Date() }]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra' }]));
      formJsonConfig.loadReasonOptions.mockImplementation(
        defaultLoadReasonOptionsImpl([{ id: 30, label: 'Audited Financial Statement' }]),
      );

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items[0]?.reasonForExemptionLabel).toBe('Reason #23');
    });

    it('resolves censusCode, falling back to sbCode when censusCode is not set', async () => {
      const requestOid = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([{ _id: requestOid, ulb: ulbOid, data: [entry({ formId: 23 })], createdAt: new Date() }]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra', censusCode: null, sbCode: 'SB-1' }]));

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items[0]?.ulb).toEqual({ _id: ulbOid.toString(), name: 'Agra', censusCode: 'SB-1' });
    });

    it('prefers censusCode over sbCode when both are set', async () => {
      const requestOid = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([{ _id: requestOid, ulb: ulbOid, data: [entry({ formId: 23 })], createdAt: new Date() }]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra', censusCode: 'CC-1', sbCode: 'SB-1' }]));

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items[0]?.ulb).toEqual({ _id: ulbOid.toString(), name: 'Agra', censusCode: 'CC-1' });
    });

    it('flattens multiple entries from one document into separate rows', async () => {
      const requestOid = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([
          {
            _id: requestOid,
            ulb: ulbOid,
            data: [
              entry({ formId: 23 }),
              entry({ formId: 30, currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }),
            ],
            createdAt: new Date(),
          },
        ]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra' }]));

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items).toHaveLength(2);
      expect(result.data?.items.map((item) => item.formId)).toEqual([23, 30]);
      expect(result.data?.total).toBe(2);
    });

    it('paginates flattened rows in memory, not documents', async () => {
      const requestOid = new Types.ObjectId();
      model.find.mockReturnValue(
        findChain([
          {
            _id: requestOid,
            ulb: ulbOid,
            data: [entry({ formId: 23 }), entry({ formId: 30 })],
            createdAt: new Date(),
          },
        ]),
      );
      ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra' }]));

      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 1 }, stateReviewer);

      expect(result.data?.items).toHaveLength(1);
      expect(result.data?.total).toBe(2);
      expect(result.data?.pages).toBe(2);
    });

    describe('filters', () => {
      const twoUlbDoc = (overrides: Record<string, unknown> = {}) => ({
        _id: new Types.ObjectId(),
        ulb: ulbOid,
        data: [
          entry({ formId: 23, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }),
          entry({ formId: 30, currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }),
        ],
        createdAt: new Date(),
        ...overrides,
      });

      beforeEach(() => {
        model.find.mockReturnValue(findChain([twoUlbDoc()]));
        ulbModel.find.mockReturnValue(q([{ _id: ulbOid, name: 'Agra', censusCode: 'CC-9', sbCode: null }]));
      });

      it('filters by reasonForExemption', async () => {
        const result = await service.list(
          stateOid.toString(),
          yearOid.toString(),
          { page: 1, limit: 10, reasonForExemption: 30 },
          stateReviewer,
        );

        expect(result.data?.items.map((i) => i.formId)).toEqual([30]);
        expect(result.data?.total).toBe(1);
      });

      it('filters by status', async () => {
        const result = await service.list(
          stateOid.toString(),
          yearOid.toString(),
          { page: 1, limit: 10, status: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA },
          stateReviewer,
        );

        expect(result.data?.items.map((i) => i.formId)).toEqual([30]);
        expect(result.data?.total).toBe(1);
      });

      it('searches case-insensitively by ULB name', async () => {
        const result = await service.list(
          stateOid.toString(),
          yearOid.toString(),
          { page: 1, limit: 10, search: 'agr' },
          stateReviewer,
        );

        expect(result.data?.total).toBe(2);
      });

      it('searches by the resolved censusCode (sbCode fallback included)', async () => {
        const result = await service.list(
          stateOid.toString(),
          yearOid.toString(),
          { page: 1, limit: 10, search: 'CC-9' },
          stateReviewer,
        );

        expect(result.data?.total).toBe(2);
      });

      it('returns nothing when the search matches neither name nor censusCode', async () => {
        const result = await service.list(
          stateOid.toString(),
          yearOid.toString(),
          { page: 1, limit: 10, search: 'no-such-ulb' },
          stateReviewer,
        );

        expect(result.data?.items).toEqual([]);
        expect(result.data?.total).toBe(0);
      });

      it('combines reasonForExemption, status, and search with AND semantics', async () => {
        const result = await service.list(
          stateOid.toString(),
          yearOid.toString(),
          {
            page: 1,
            limit: 10,
            reasonForExemption: 23,
            status: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
            search: 'agra',
          },
          stateReviewer,
        );

        // formId 23 is UNDER_REVIEW_BY_MOHUA in the fixture, not SUBMISSION_ACKNOWLEDGED_BY_MOHUA - no row satisfies all three.
        expect(result.data?.items).toEqual([]);
        expect(result.data?.total).toBe(0);
      });
    });

    it("rejects a state user listing another state's requests", async () => {
      await expect(
        service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, otherStateUser),
      ).rejects.toThrow(ForbiddenException);
    });

    it('returns an empty page when the state has no requests yet', async () => {
      const result = await service.list(stateOid.toString(), yearOid.toString(), { page: 1, limit: 10 }, stateReviewer);

      expect(result.data?.items).toEqual([]);
      expect(result.data?.total).toBe(0);
      expect(result.data?.pages).toBe(0);
    });
  });
});
