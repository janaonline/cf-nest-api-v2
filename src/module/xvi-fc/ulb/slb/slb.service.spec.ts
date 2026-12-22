import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { SlbService } from './slb.service';
import { SlbForm } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { Adc } from 'src/schemas/adc.schema';
import { Year } from 'src/schemas/year.schema';
import { DynamicFormValidationService } from 'src/module/xvi-fc/common/dynamic-form-validation/dynamic-form-validation.service';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { SlbFormJsonConfigService } from './services/slb-form-json.service';
import { UlbEligibilityService } from 'src/module/ulb-eligibility/ulb-eligibility.service';
import { YearAccessService } from 'src/module/xvi-fc/common/services/year-access.service';
import { ExemptionResolverService } from 'src/module/xvi-fc/common/services/exemption-resolver.service';
import { SlbSubmissionsListService } from './services/slb-submissions-list.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { AccessLevel, Permission, Scope, UserRole } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { SlbFormLog } from 'src/schemas/xvi-fc/ulb/slb-form-log.schema';
import { User } from 'src/schemas/user/user.schema';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import type { SaveSlbDto } from './dto/save-slb.dto';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function q<T>(value: T) {
  const chain: Record<string, unknown> = {};
  for (const m of ['lean', 'select', 'sort', 'populate', 'exec']) {
    chain[m] = jest.fn().mockReturnValue(chain);
  }
  chain['exec'] = jest.fn().mockResolvedValue(value);
  chain['then'] = (ful: (v: T) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(value).then(ful, rej);
  chain['catch'] = (rej: (e: unknown) => unknown) => Promise.resolve(value).catch(rej);
  chain['finally'] = (fin: () => void) => Promise.resolve(value).finally(fin);
  return chain;
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const ulbOid = new Types.ObjectId();
const otherUlbOid = new Types.ObjectId();
const stateOid = new Types.ObjectId();
const yearOid = new Types.ObjectId('67d7d136d3d038946a5239e9'); // 2026-27
const docOid = new Types.ObjectId();

const ulbUser = (ulb: Types.ObjectId, accessLevel: AccessLevel | null = AccessLevel.EDITOR): AuthUser =>
  ({
    _id: new Types.ObjectId().toString(),
    scope: Scope.ULB,
    accessLevel,
    ulb,
  }) as unknown as AuthUser;

const stateUser = (state: Types.ObjectId): AuthUser =>
  ({
    _id: new Types.ObjectId().toString(),
    scope: Scope.STATE,
    state,
  }) as unknown as AuthUser;

// MoHUA viewer: holds VIEW_STATUS_REPORTS, which is what the SLB read check requires.
const mohuaUser = (permissionDeny: Permission[] = []): AuthUser =>
  ({
    _id: new Types.ObjectId().toString(),
    role: 'MoHUA',
    scope: Scope.MOHUA,
    xviFcSubrole: 'viewer',
    ...(permissionDeny.length ? { permissionOverrides: { allow: [], deny: permissionDeny } } : {}),
  }) as unknown as AuthUser;

const adminUser: AuthUser = {
  _id: new Types.ObjectId().toString(),
  scope: Scope.ADMIN,
} as unknown as AuthUser;

// getEffectivePermissions grants REVIEW_ULB_SUBMISSIONS only to the 'admin'/'reviewer' STATE
// subroles (defaults to 'viewer', which lacks it) and to role === UserRole.ADMIN — stateUser()/
// adminUser above don't set either, so listUlbSlbForms tests need their own fixtures.
const stateReviewer = (state: Types.ObjectId): AuthUser =>
  ({
    _id: new Types.ObjectId().toString(),
    scope: Scope.STATE,
    state,
    xviFcSubrole: 'reviewer',
  }) as unknown as AuthUser;

const adminReviewer: AuthUser = {
  _id: new Types.ObjectId().toString(),
  role: UserRole.ADMIN,
  scope: Scope.ADMIN,
} as unknown as AuthUser;

const mockFormDoc = {
  _id: docOid,
  ulb: ulbOid,
  year: yearOid,
  currentFormStatus: FORM_STATUS.IN_PROGRESS,
  data: {},
  toObject: () => ({
    _id: docOid,
    ulb: ulbOid,
    year: yearOid,
    currentFormStatus: FORM_STATUS.IN_PROGRESS,
    data: {},
  }),
};

const mockSlbFields = [
  { key: 'ind1_actual', formFieldType: 'number', label: 'Indicator 1 Actual', fieldTypes: ['SLB_MAIN_FORM_FIELDS'] },
  {
    key: 'checkboxConfirmation',
    formFieldType: 'checkbox',
    label: 'Confirmation',
    fieldTypes: ['SLB_MAIN_FORM_FIELDS'],
    validations: [{ name: 'requiredTrue', validator: null, message: 'You must confirm.' }],
  },
];

const validDto: SaveSlbDto = {
  ulbId: ulbOid.toString(),
  yearId: yearOid.toString(),
  data: { ind1_actual: 10 },
};

/** A reloadable form conflict (`errors._form` code `conflict`), not an ordinary field validation 400. */
const expectFormConflict = async (call: Promise<unknown>) => {
  const err: unknown = await call.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(BadRequestException);
  expect((err as BadRequestException).getResponse()).toMatchObject({
    errors: { _form: [expect.objectContaining({ code: 'conflict' })] },
  });
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('SlbService', () => {
  let service: SlbService;
  let formModel: Record<string, jest.Mock>;
  let ulbModel: Record<string, jest.Mock>;
  let slbFormJsonConfig: Partial<SlbFormJsonConfigService>;
  let validator: Partial<DynamicFormValidationService>;
  let yearAccessService: { isFormExempt: jest.Mock };
  let exemptionResolver: { resolveDiscretionaryDisplay: jest.Mock; assertNoLiveDiscretionary: jest.Mock };
  let submissionsList: { list: jest.Mock };
  const listResult = { total: 0, page: 1, pageSize: 20, rows: [], counts: {}, statusLabels: {} };
  let logModel: { create: jest.Mock };
  let adminWorkflowConfig: { getStatusLabelResolver: jest.Mock; getStatusLabels: jest.Mock };
  let session: Record<string, jest.Mock>;
  // The configured SLB label for 4, as `formjsons.adminWorkflow.statusLabels` would give it.
  const labelOf = (s: number) => (s === FORM_STATUS.RETURNED_BY_STATE ? 'Returned' : getFormStatusLabel(s));

  beforeEach(async () => {
    session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      inTransaction: jest.fn().mockReturnValue(true),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    formModel = {
      findOne: jest.fn().mockReturnValue(q(null)), // default: no existing doc
      findOneAndUpdate: jest.fn().mockReturnValue(q(mockFormDoc)),
      // create(doc) for a draft; create([doc], { session }) inside the submit transaction.
      create: jest.fn((docs: unknown) => Promise.resolve(Array.isArray(docs) ? [mockFormDoc] : mockFormDoc)),
      deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }),
    };
    (formModel as unknown as { db: unknown }).db = { startSession: jest.fn().mockResolvedValue(session) };
    logModel = { create: jest.fn().mockResolvedValue([{}]) };
    ulbModel = {
      findById: jest.fn().mockReturnValue(q({ _id: ulbOid, state: stateOid })),
      find: jest.fn().mockReturnValue(q([])), // default: no candidate ULBs need an exemption lookup
      aggregate: jest.fn().mockReturnValue(q([{ data: [], totalCount: [], counts: [] }])),
    };
    slbFormJsonConfig = {
      loadFields: jest.fn().mockResolvedValue(mockSlbFields),
    };
    validator = {
      validateDraftAndBuildPayload: jest.fn().mockReturnValue({
        isValid: true,
        errors: {},
        sanitizedPayload: { ind1_actual: 10 },
      }),
      validateFinalSubmitAndBuildPayload: jest.fn().mockReturnValue({
        isValid: true,
        errors: {},
        sanitizedPayload: { ind1_actual: 10 },
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SlbService,
        { provide: getModelToken(SlbForm.name), useValue: formModel },
        { provide: getModelToken(Ulb.name), useValue: ulbModel },
        { provide: getModelToken(Adc.name), useValue: { find: jest.fn(), findById: jest.fn(), exists: jest.fn() } },
        { provide: DynamicFormValidationService, useValue: validator },
        { provide: FileTokenService, useValue: { signFileUrl: jest.fn((u: string) => `signed::${u}`) } },
        { provide: SlbFormJsonConfigService, useValue: slbFormJsonConfig },
        {
          provide: UlbEligibilityService,
          useValue: {
            assertUlbEligibleForGrantCycle: jest.fn().mockResolvedValue(undefined),
            getIneligibleUlbTypeIds: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: getModelToken(Year.name),
          useValue: { findById: jest.fn().mockReturnValue(q({ _id: yearOid, year: '2026-27' })) },
        },
        {
          provide: YearAccessService,
          useValue: (yearAccessService = { isFormExempt: jest.fn().mockResolvedValue(false) }),
        },
        {
          provide: SlbSubmissionsListService,
          useValue: (submissionsList = { list: jest.fn().mockResolvedValue(listResult) }),
        },
        { provide: getModelToken(SlbFormLog.name), useValue: logModel },
        {
          provide: getModelToken(User.name),
          useValue: { findById: jest.fn().mockReturnValue(q({ name: 'R. Debbarma' })) },
        },
        {
          provide: ExemptionResolverService,
          useValue: (exemptionResolver = {
            resolveDiscretionaryDisplay: jest
              .fn()
              .mockResolvedValue({ exemptionStatus: null, exemptionMohuaRemarks: null }),
            assertNoLiveDiscretionary: jest.fn().mockResolvedValue(undefined),
          }),
        },
        {
          provide: AdminWorkflowConfigService,
          useValue: (adminWorkflowConfig = {
            getStatusLabelResolver: jest.fn().mockResolvedValue(labelOf),
            getStatusLabels: jest.fn().mockResolvedValue({ [FORM_STATUS.RETURNED_BY_STATE]: 'Returned' }),
          }),
        },
      ],
    }).compile();

    service = module.get<SlbService>(SlbService);
  });

  describe('resolveEffectiveUlbId', () => {
    it('resolves a ULB user to their own ulb', async () => {
      const id = await service.resolveEffectiveUlbId(ulbUser(ulbOid));
      expect(id).toBe(ulbOid.toString());
    });

    it('rejects a ULB user requesting a different ulb', async () => {
      await expect(service.resolveEffectiveUlbId(ulbUser(ulbOid), otherUlbOid.toString())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('requires an explicit ulbId for STATE users', async () => {
      await expect(service.resolveEffectiveUlbId(stateUser(stateOid))).rejects.toThrow(BadRequestException);
    });

    it('requires an explicit ulbId for ADMIN users', async () => {
      await expect(service.resolveEffectiveUlbId(adminUser)).rejects.toThrow(BadRequestException);
    });

    it('lets MOHUA name any ULB, and requires one', async () => {
      await expect(service.resolveEffectiveUlbId(mohuaUser(), otherUlbOid.toString())).resolves.toBe(
        otherUlbOid.toString(),
      );
      await expect(service.resolveEffectiveUlbId(mohuaUser())).rejects.toThrow(BadRequestException);
    });
  });

  describe('assertCanReadSlb', () => {
    it('allows a STATE user to read a ULB within their own state', async () => {
      await expect(service.assertCanReadSlb(stateUser(stateOid), ulbOid.toString())).resolves.toBeUndefined();
    });

    it('allows a MOHUA user to read any ULB (read-only, not state-scoped)', async () => {
      await expect(service.assertCanReadSlb(mohuaUser(), otherUlbOid.toString())).resolves.toBeUndefined();
    });

    it('allows a PMU user to read any ULB (its Overview is the MoHUA dashboard)', async () => {
      const pmuUser = {
        _id: new Types.ObjectId().toString(),
        role: 'MOHUA_PMU',
        scope: Scope.PMU,
        xviFcSubrole: 'viewer',
      };
      await expect(
        service.assertCanReadSlb(pmuUser as unknown as AuthUser, otherUlbOid.toString()),
      ).resolves.toBeUndefined();
    });

    it('rejects a MOHUA user whose view permission has been denied', async () => {
      await expect(
        service.assertCanReadSlb(mohuaUser([Permission.VIEW_STATUS_REPORTS]), ulbOid.toString()),
      ).rejects.toThrow(ForbiddenException);
    });

    it("lets an ADC user read only their own ADC's ULB, while the State can read any ULB of its state", async () => {
      const adcOid = new Types.ObjectId();
      const adcReviewer = { ...stateUser(stateOid), adc: adcOid.toString() } as AuthUser;

      ulbModel.findById.mockReturnValue(q({ _id: ulbOid, state: stateOid, adc: adcOid }));
      await expect(service.assertCanReadSlb(adcReviewer, ulbOid.toString())).resolves.toBeUndefined();
      await expect(service.assertCanReadSlb(stateUser(stateOid), ulbOid.toString())).resolves.toBeUndefined();

      ulbModel.findById.mockReturnValue(q({ _id: ulbOid, state: stateOid, adc: new Types.ObjectId() }));
      await expect(service.assertCanReadSlb(adcReviewer, ulbOid.toString())).rejects.toThrow(ForbiddenException);
    });

    it('rejects a STATE user reading a ULB outside their own state', async () => {
      ulbModel.findById.mockReturnValue(q({ _id: ulbOid, state: new Types.ObjectId() }));
      await expect(service.assertCanReadSlb(stateUser(stateOid), ulbOid.toString())).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('getForm', () => {
    it('signs a CommonFile-shaped stored value (path) into a downloadable fileUrl', async () => {
      (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([
        {
          key: 'supportingDocumentFile',
          formFieldType: 'file',
          label: 'Supporting Document',
          fieldTypes: ['SLB_MAIN_FORM_FIELDS'],
        },
      ]);

      const storedPath =
        'xvi-fc/ulb/681dd165c11cf21bf1cfd06a/2026-27/slb/supporting-document/income-statement-schedules.pdf';
      formModel.findOne.mockReturnValue(
        q({
          _id: docOid,
          currentFormStatus: FORM_STATUS.IN_PROGRESS,
          data: {
            supportingDocumentFile: {
              originalName: 'income-statement-schedules.pdf',
              path: storedPath,
              mimeType: 'application/pdf',
              extension: 'pdf',
              sizeKb: 964.44,
              pageCount: 6,
            },
          },
        }),
      );

      const result = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

      const questions = (result.data as { questions: Array<{ key: string; value?: Record<string, unknown> }> })
        .questions;
      const fileQuestion = questions.find((q) => q.key === 'supportingDocumentFile');

      expect(fileQuestion?.value?.['fileUrl']).toBe(`signed::${storedPath}`);
      expect(fileQuestion?.value?.['path']).toBe(storedPath);
    });

    describe('Portal Admin return', () => {
      const decidedAt = new Date('2026-11-24T10:50:12.000Z');
      const adminDecision = {
        status: 'RETURNED',
        note: 'Water supply coverage entered as 1200. Please enter it as a percentage.',
        decidedBy: { userId: new Types.ObjectId(), role: 'ADMIN', name: 'A. Kumar', ipAddress: null, userAgent: null },
        decidedAt,
        action: 'RETURN_TO_ULB',
        fromStatus: FORM_STATUS.APPROVED_BY_STATE,
        toStatus: FORM_STATUS.RETURNED_BY_STATE,
        requestedBy: 'S. Das, Nodal Officer',
      };

      it("shows a returned form as 'Returned' with the admin's remark, never the requester", async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        formModel.findOne.mockReturnValue(
          q({ _id: docOid, currentFormStatus: FORM_STATUS.RETURNED_BY_STATE, data: {}, adminDecision }),
        );

        const { data } = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

        expect(data?.currentFormStatusLabel).toBe('Returned');
        expect(data?.returnInfo).toEqual({ remark: adminDecision.note, returnedAt: decidedAt.toISOString() });
        expect(JSON.stringify(data?.returnInfo)).not.toContain('S. Das');
        expect(data?.permissions.canEdit).toBe(true);
      });

      it('hides the old remark once the ULB has resubmitted (status back at 8)', async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        formModel.findOne.mockReturnValue(
          q({ _id: docOid, currentFormStatus: FORM_STATUS.APPROVED_BY_STATE, data: {}, adminDecision }),
        );

        const { data } = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

        expect(data?.returnInfo).toBeNull();
        expect(data?.currentFormStatusLabel).toBe('Approved by State');
      });
    });

    describe("State's discretionary exemption request", () => {
      it('locks the form and reports the request while it is pending MoHUA review', async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.IN_PROGRESS, data: {} }));
        exemptionResolver.resolveDiscretionaryDisplay.mockResolvedValue({
          exemptionStatus: 'PENDING',
          exemptionMohuaRemarks: null,
        });

        const { data } = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

        expect(data?.exemptionStatus).toBe('PENDING');
        expect(data?.permissions.canEdit).toBe(false);
        expect(data?.permissions.canFinalSubmit).toBe(false);
      });

      it('keeps the form editable after MoHUA rejects the request, and shows the remark', async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.IN_PROGRESS, data: {} }));
        exemptionResolver.resolveDiscretionaryDisplay.mockResolvedValue({
          exemptionStatus: 'REJECTED',
          exemptionMohuaRemarks: 'Data is available',
        });

        const { data } = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

        expect(data?.exemptionStatus).toBe('REJECTED');
        expect(data?.exemptionMohuaRemarks).toBe('Data is available');
        expect(data?.permissions.canEdit).toBe(true);
      });
    });

    it('resolves designYear to the target year and actualYearLabel to the prior year', async () => {
      (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
      formModel.findOne.mockReturnValue(q(null));

      const result = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

      const data = result.data as { designYear: string; actualYearLabel: string | null };
      expect(data.designYear).toBe('2026-27');
      expect(data.actualYearLabel).toBe('2025-26');
    });

    describe('dynamic year access exemption', () => {
      it('does not materialize a stub when the ULB is not exempted (default)', async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        formModel.findOne.mockReturnValue(q(null));

        const result = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

        expect(formModel.findOneAndUpdate).not.toHaveBeenCalled();
        expect((result.data as { currentFormStatus: number }).currentFormStatus).toBe(FORM_STATUS.NOT_STARTED);
      });

      it('materializes an exemption stub and returns it when the ULB is exempted', async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        yearAccessService.isFormExempt.mockResolvedValue(true);

        const stub = {
          _id: docOid,
          currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
          isExemptionStub: true,
          data: {},
        };
        formModel.findOne
          .mockReturnValueOnce(q(null)) // first read: no record yet
          .mockReturnValueOnce(q(stub)); // re-read after upsert

        const result = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

        expect(formModel.findOneAndUpdate).toHaveBeenCalledWith(
          expect.objectContaining({ ulb: ulbOid, year: yearOid }),
          expect.objectContaining({
            $setOnInsert: expect.objectContaining({
              currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
              isExemptionStub: true,
            }),
          }),
          { upsert: true },
        );
        expect((result.data as { currentFormStatus: number }).currentFormStatus).toBe(
          FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
        );
      });

      it('never writes a stub for the Portal Admin, who only views (an exempt ULB shows Not Started)', async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        yearAccessService.isFormExempt.mockResolvedValue(true);
        formModel.findOne.mockReturnValue(q(null));

        const result = await service.getForm(ulbOid.toString(), yearOid.toString(), adminUser);

        expect(formModel.findOneAndUpdate).not.toHaveBeenCalled();
        expect((result.data as { currentFormStatus: number }).currentFormStatus).toBe(FORM_STATUS.NOT_STARTED);
      });

      it('never checks exemption when a real record already exists (golden rule)', async () => {
        (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
        formModel.findOne.mockReturnValue(q(mockFormDoc)); // real, in-progress record

        await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

        expect(formModel.findOneAndUpdate).not.toHaveBeenCalled();
      });

      describe('undoing an exemption (existing stub, no longer exempt)', () => {
        const stub = {
          _id: docOid,
          currentFormStatus: FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
          isExemptionStub: true,
          data: {},
        };

        it('is a no-op when still exempt - the stub is returned unchanged', async () => {
          (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
          yearAccessService.isFormExempt.mockResolvedValue(true);
          formModel.findOne.mockReturnValue(q(stub));

          const result = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

          expect(formModel.deleteOne).not.toHaveBeenCalled();
          expect((result.data as { currentFormStatus: number }).currentFormStatus).toBe(
            FORM_STATUS.EXEMPTED_ACKNOWLEDGED,
          );
        });

        it('deletes the stub (filtered on isExemptionStub:true) when the admin has undone the exemption', async () => {
          (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
          yearAccessService.isFormExempt.mockResolvedValue(false);
          formModel.findOne.mockReturnValue(q(stub));

          const result = await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

          expect(formModel.deleteOne).toHaveBeenCalledWith({ _id: docOid, isExemptionStub: true });
          expect((result.data as { currentFormStatus: number }).currentFormStatus).toBe(FORM_STATUS.NOT_STARTED);
        });

        it('leaves the stub alone for the Portal Admin, who only views', async () => {
          (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
          yearAccessService.isFormExempt.mockResolvedValue(false);
          formModel.findOne.mockReturnValue(q(stub));

          const { data } = await service.getForm(ulbOid.toString(), yearOid.toString(), adminUser);

          expect(formModel.deleteOne).not.toHaveBeenCalled();
          expect(data?.currentFormStatus).toBe(FORM_STATUS.EXEMPTED_ACKNOWLEDGED);
        });

        it('does not revalidate a real (non-stub) record', async () => {
          (slbFormJsonConfig.loadFields as jest.Mock).mockResolvedValue([]);
          formModel.findOne.mockReturnValue(q(mockFormDoc)); // isExemptionStub is undefined

          await service.getForm(ulbOid.toString(), yearOid.toString(), ulbUser(ulbOid));

          expect(yearAccessService.isFormExempt).not.toHaveBeenCalled();
          expect(formModel.deleteOne).not.toHaveBeenCalled();
        });
      });
    });
  });

  describe('assertCanSubmitSlb', () => {
    it('rejects a ULB viewer from submitting', async () => {
      await expect(service.assertCanSubmitSlb(ulbUser(ulbOid, AccessLevel.VIEWER), ulbOid.toString())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('rejects STATE users from submitting', async () => {
      await expect(service.assertCanSubmitSlb(stateUser(stateOid), ulbOid.toString())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows the owning ULB editor to submit', async () => {
      await expect(
        service.assertCanSubmitSlb(ulbUser(ulbOid, AccessLevel.EDITOR), ulbOid.toString()),
      ).resolves.toBeUndefined();
    });
  });

  describe('saveDraft', () => {
    it('creates a new draft when none exists and sets status to IN_PROGRESS', async () => {
      const result = await service.saveDraft(validDto, ulbUser(ulbOid));

      expect(formModel.create).toHaveBeenCalledWith(
        expect.objectContaining({ ulb: ulbOid, currentFormStatus: FORM_STATUS.IN_PROGRESS }),
      );
      expect(result.success).toBe(true);
    });

    it("answers a first save like any other: the year's configured label, and no adminDecision", async () => {
      adminWorkflowConfig.getStatusLabelResolver.mockResolvedValue((st: number) =>
        st === FORM_STATUS.IN_PROGRESS ? 'Draft' : labelOf(st),
      );
      // The schema default puts adminDecision: null on every new form.
      formModel.create.mockResolvedValueOnce({ toObject: () => ({ ...mockFormDoc.toObject(), adminDecision: null }) });

      const result = await service.saveDraft(validDto, ulbUser(ulbOid));

      expect(adminWorkflowConfig.getStatusLabelResolver).toHaveBeenCalledWith(32, validDto.yearId);
      expect(result.data).not.toHaveProperty('adminDecision');
      expect(result.data).toHaveProperty('currentFormStatusLabel', 'Draft');
    });

    it('throws when validation fails', async () => {
      (validator.validateDraftAndBuildPayload as jest.Mock).mockReturnValue({
        isValid: false,
        errors: { ind1_actual: [{ field: 'ind1_actual', code: 'required', message: 'Required' }] },
        sanitizedPayload: {},
      });

      await expect(service.saveDraft(validDto, ulbUser(ulbOid))).rejects.toThrow(BadRequestException);
    });

    it('blocks a viewer from saving a draft', async () => {
      await expect(service.saveDraft(validDto, ulbUser(ulbOid, AccessLevel.VIEWER))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it("keeps a returned form at RETURNED_BY_STATE (shown 'Returned') while the ULB edits, like DUR", async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.RETURNED_BY_STATE }));

      const result = await service.saveDraft(validDto, ulbUser(ulbOid));

      const [filter, update] = formModel.findOneAndUpdate.mock.calls[0];
      expect(filter).toMatchObject({ currentFormStatus: FORM_STATUS.RETURNED_BY_STATE });
      expect(update.$set.currentFormStatus).toBe(FORM_STATUS.RETURNED_BY_STATE);
      expect((result.data as { currentFormStatusLabel: string }).currentFormStatusLabel).toBe('Returned');
    });

    it("never sends the admin's decision (IP, user agent, requester) back to the ULB", async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.RETURNED_BY_STATE }));
      formModel.findOneAndUpdate.mockReturnValue(q({ ...mockFormDoc, adminDecision: { requestedBy: 'S. Das' } }));

      const result = await service.saveDraft(validDto, ulbUser(ulbOid));

      expect(result.data).not.toHaveProperty('adminDecision');
      expect(result.data).toHaveProperty('currentFormStatusLabel', 'Returned');
    });

    it('moves an in-progress draft to IN_PROGRESS, pinned on the status it read', async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.IN_PROGRESS }));

      await service.saveDraft(validDto, ulbUser(ulbOid));

      const [filter, update] = formModel.findOneAndUpdate.mock.calls[0];
      expect(filter).toMatchObject({ currentFormStatus: FORM_STATUS.IN_PROGRESS });
      expect(update.$set.currentFormStatus).toBe(FORM_STATUS.IN_PROGRESS);
    });

    it('refuses when a submit landed between the read and the write, instead of undoing it', async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.IN_PROGRESS }));
      formModel.findOneAndUpdate.mockReturnValue(q(null));

      await expectFormConflict(service.saveDraft(validDto, ulbUser(ulbOid)));
    });

    it('turns a duplicate key (two first saves at once) into a conflict, not a 500', async () => {
      formModel.create.mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

      await expectFormConflict(service.saveDraft(validDto, ulbUser(ulbOid)));
    });

    it('strips the requiredTrue validator before validating, so an unchecked confirmation checkbox does not block a draft', async () => {
      await service.saveDraft(validDto, ulbUser(ulbOid));

      const fieldsPassed = (validator.validateDraftAndBuildPayload as jest.Mock).mock.calls[0][0];
      const checkboxField = fieldsPassed.find((f: { key: string }) => f.key === 'checkboxConfirmation');
      expect(checkboxField.validations).toEqual([]);
    });
  });

  describe("blocked by the State's exemption request", () => {
    beforeEach(() => {
      exemptionResolver.assertNoLiveDiscretionary.mockRejectedValue(new ConflictException('pending'));
    });

    it('refuses a draft save with 409 and writes nothing', async () => {
      await expect(service.saveDraft(validDto, ulbUser(ulbOid))).rejects.toThrow(ConflictException);
      expect(formModel.create).not.toHaveBeenCalled();
      expect(formModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('refuses a final submit with 409 and writes nothing', async () => {
      await expect(service.finalSubmit(validDto, ulbUser(ulbOid))).rejects.toThrow(ConflictException);
      expect(formModel.create).not.toHaveBeenCalled();
      expect(logModel.create).not.toHaveBeenCalled();
    });
  });

  describe('finalSubmit', () => {
    it('transitions status to APPROVED_BY_STATE on first submit and logs NOT_STARTED -> APPROVED_BY_STATE', async () => {
      const result = await service.finalSubmit(validDto, ulbUser(ulbOid));

      expect(formModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ ulb: ulbOid, state: stateOid, currentFormStatus: FORM_STATUS.APPROVED_BY_STATE })],
        { session },
      );
      expect(logModel.create).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            slbFormId: docOid,
            action: 'SUBMITTED',
            actorStage: 'ULB',
            fromStatus: FORM_STATUS.NOT_STARTED,
            toStatus: FORM_STATUS.APPROVED_BY_STATE,
            // The submitted (sanitized) values, since the form's own `data` is overwritten by the next save.
            data: { ind1_actual: 10 },
          }),
        ],
        { session },
      );
      expect(session.commitTransaction).toHaveBeenCalled();
      expect(result.success).toBe(true);
    });

    it('resubmits a returned form straight back to 8 and logs Returned -> Approved by State with the actor', async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.RETURNED_BY_STATE }));
      const req = { headers: { 'x-forwarded-for': '103.1.2.3', 'user-agent': 'jest' }, socket: {} } as never;

      await service.finalSubmit(validDto, ulbUser(ulbOid), req);

      const [filter, update, options] = formModel.findOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({ _id: docOid, currentFormStatus: FORM_STATUS.RETURNED_BY_STATE });
      expect(update.$set.currentFormStatus).toBe(FORM_STATUS.APPROVED_BY_STATE);
      expect(options).toMatchObject({ session });
      expect(logModel.create.mock.calls[0][0][0]).toMatchObject({
        action: 'SUBMITTED',
        fromStatus: FORM_STATUS.RETURNED_BY_STATE,
        fromStatusLabel: 'Returned',
        toStatus: FORM_STATUS.APPROVED_BY_STATE,
        toStatusLabel: 'Approved by State',
        userInfo: expect.objectContaining({ name: 'R. Debbarma', ipAddress: '103.1.2.3', userAgent: 'jest' }),
      });
    });

    it("never sends the admin's decision back to the ULB on a resubmit", async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.RETURNED_BY_STATE }));
      formModel.findOneAndUpdate.mockReturnValue(q({ ...mockFormDoc, adminDecision: { requestedBy: 'S. Das' } }));

      const result = await service.finalSubmit(validDto, ulbUser(ulbOid));

      expect(result.data).not.toHaveProperty('adminDecision');
    });

    it('turns a Mongo write conflict (two submits, or a submit racing an admin return) into a conflict, not a 500', async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.IN_PROGRESS }));
      const conflict = q(null);
      conflict['exec'] = jest.fn().mockRejectedValue(Object.assign(new Error('WriteConflict'), { code: 112 }));
      formModel.findOneAndUpdate.mockReturnValue(conflict);

      await expectFormConflict(service.finalSubmit(validDto, ulbUser(ulbOid)));
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(logModel.create).not.toHaveBeenCalled();
    });

    it('turns a duplicate key (two first submits at once) into a conflict, not a 500', async () => {
      formModel.create.mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

      await expectFormConflict(service.finalSubmit(validDto, ulbUser(ulbOid)));
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(logModel.create).not.toHaveBeenCalled();
    });

    it('writes no log and rolls back when the status moved between the read and the write', async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.RETURNED_BY_STATE }));
      formModel.findOneAndUpdate.mockReturnValue(q(null));

      await expectFormConflict(service.finalSubmit(validDto, ulbUser(ulbOid)));
      expect(logModel.create).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('blocks re-submission when status does not allow it', async () => {
      formModel.findOne.mockReturnValue(q({ _id: docOid, currentFormStatus: FORM_STATUS.APPROVED_BY_STATE }));

      await expect(service.finalSubmit(validDto, ulbUser(ulbOid))).rejects.toThrow(ForbiddenException);
    });

    it('keeps the requiredTrue validator intact — final submit still enforces the confirmation checkbox', async () => {
      await service.finalSubmit(validDto, ulbUser(ulbOid));

      const fieldsPassed = (validator.validateFinalSubmitAndBuildPayload as jest.Mock).mock.calls[0][0];
      const checkboxField = fieldsPassed.find((f: { key: string }) => f.key === 'checkboxConfirmation');
      expect(checkboxField.validations).toEqual([
        { name: 'requiredTrue', validator: null, message: 'You must confirm.' },
      ]);
    });
  });

  describe('listUlbSlbForms', () => {
    const baseDto = { designYearId: yearOid.toString(), page: 1, pageSize: 20 };

    it('rejects a ULB-scope caller', async () => {
      await expect(service.listUlbSlbForms(baseDto, ulbUser(ulbOid))).rejects.toThrow(ForbiddenException);
      expect(submissionsList.list).not.toHaveBeenCalled();
    });

    it('scopes a STATE user to their own state, whatever stateId they send', async () => {
      const other = new Types.ObjectId();

      const result = await service.listUlbSlbForms(
        { ...baseDto, stateId: other.toString(), sortField: 'formStatus', status: [4, 16] },
        stateReviewer(stateOid),
      );

      expect(submissionsList.list).toHaveBeenCalledWith(
        expect.objectContaining({ stateId: stateOid, sortField: 'formStatus', status: [4, 16], page: 1, pageSize: 20 }),
      );
      expect(result.data).toEqual(listResult);
    });

    it("passes an ADC user's own ADC to the list, and none for a State user", async () => {
      const adcOid = new Types.ObjectId();
      await service.listUlbSlbForms(baseDto, { ...stateReviewer(stateOid), adc: adcOid.toString() } as AuthUser);
      expect(submissionsList.list.mock.calls[0][0].adcId).toEqual(adcOid);

      await service.listUlbSlbForms(baseDto, stateReviewer(stateOid));
      expect(submissionsList.list.mock.calls[1][0].adcId).toBeNull();
    });

    it('marks no row reviewable (SLB has no approve/return step) and names no ADC for a State-owned ULB', async () => {
      const row = { ulbId: ulbOid, ulbName: 'Khowai', adcId: null };
      submissionsList.list.mockResolvedValueOnce({ ...listResult, total: 1, rows: [row] });

      const result = await service.listUlbSlbForms(baseDto, stateReviewer(stateOid));

      expect(result.data?.rows).toEqual([{ ...row, adcName: null, canReview: false }]);
    });

    it('lets ADMIN list every state, or the one it filters on', async () => {
      await service.listUlbSlbForms(baseDto, adminReviewer);
      expect(submissionsList.list.mock.calls[0][0].stateId).toBeNull();

      await service.listUlbSlbForms({ ...baseDto, stateId: stateOid.toString() }, adminReviewer);
      expect(submissionsList.list.mock.calls[1][0].stateId).toEqual(stateOid);
    });
  });
});
