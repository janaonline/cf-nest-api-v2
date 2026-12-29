import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Scope, UserRole } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { XviFcEligibilityExemption } from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import { XviFcEligibilityExemptionFormLog } from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption-form-log.schema';
import { XviFcAnnualAccount } from 'src/schemas/xvi-fc/annual-account.schema';
import { XviFcSfcStatus } from 'src/schemas/xvi-fc/state/sfc-status.schema';
import { ElectedUrbanLocalBodiesForm } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import { ElectedUrbanLocalBodiesRow } from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { ConfigService } from '@nestjs/config';
import { RedisService } from 'src/core/services/redis/redis.service';
import { XviFcDur } from 'src/schemas/xvi-fc/dur.schema';
import { SlbForm } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { XviFcBankAccount } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import { XviFcUnspentStateFormRow } from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { RequestExemptionMohuaService } from './request-exemption-mohua.service';
import { mohuaUlbEligibilityCacheKey } from '../claim-letters/mohua-ulb-eligibility.cache';

/** find/findById/findOne().lean().session().exec() chain mock. */
function q<T>(value: T) {
  const chain: Record<string, unknown> = {
    lean: jest.fn(() => chain),
    session: jest.fn(() => chain),
    exec: jest.fn().mockResolvedValue(value),
  };
  return chain;
}

function makeSession() {
  return {
    startTransaction: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    abortTransaction: jest.fn().mockResolvedValue(undefined),
    endSession: jest.fn().mockResolvedValue(undefined),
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

describe('RequestExemptionMohuaService', () => {
  const requestId = new Types.ObjectId();
  const ulbId = new Types.ObjectId();
  const stateId = new Types.ObjectId();
  const yearId = new Types.ObjectId();
  const mohuaUser: AuthUser = {
    _id: new Types.ObjectId().toString(),
    role: UserRole.ADMIN,
    scope: Scope.MOHUA,
  } as AuthUser;

  let service: RequestExemptionMohuaService;
  let exemptionModel: { findById: jest.Mock; findOneAndUpdate: jest.Mock };
  let exemptionLogModel: { create: jest.Mock };
  let annualAccountModel: { findOne: jest.Mock };
  let sfcStatusModel: { findOne: jest.Mock };
  let electedBodyFormModel: { findOne: jest.Mock };
  let electedBodyRowModel: { findOne: jest.Mock };
  let durModel: { findOne: jest.Mock; find: jest.Mock };
  let slbModel: { findOne: jest.Mock; find: jest.Mock };
  let bankAccountModel: { findOne: jest.Mock; find: jest.Mock };
  let unspentRowModel: { findOne: jest.Mock };
  let formJsonService: { findActiveByDesignYearAndFormId: jest.Mock };
  let session: ReturnType<typeof makeSession>;
  let connection: { startSession: jest.Mock };
  let redis: { del: jest.Mock; incr: jest.Mock; expire: jest.Mock };

  function pendingDoc(formId: number, overrides: Record<string, unknown> = {}) {
    return {
      _id: requestId,
      state: stateId,
      year: yearId,
      ulb: ulbId,
      data: [{ formId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, ...overrides }],
    };
  }

  /** A whole-state (ulb: null) request document — e.g. an SFC (formId 22) exemption. */
  function pendingStateDoc(formId: number, overrides: Record<string, unknown> = {}) {
    return {
      _id: requestId,
      state: stateId,
      year: yearId,
      ulb: null,
      data: [{ formId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, ...overrides }],
    };
  }

  beforeEach(async () => {
    session = makeSession();
    connection = { startSession: jest.fn().mockResolvedValue(session) };
    redis = {
      del: jest.fn().mockResolvedValue(undefined),
      incr: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(undefined),
    };

    exemptionModel = {
      findById: jest.fn().mockReturnValue(q(pendingDoc(30))),
      findOneAndUpdate: jest.fn().mockReturnValue(q({ _id: requestId })),
    };
    exemptionLogModel = { create: jest.fn().mockResolvedValue([{}]) };
    annualAccountModel = { findOne: jest.fn().mockReturnValue(q(null)) };
    sfcStatusModel = { findOne: jest.fn().mockReturnValue(q(null)) };
    // No Elected Body form doc by default - nothing uploaded yet means formId 23 is always
    // eligible to approve (nothing to check). Individual tests override this to exercise
    // assertElectedBodyRowNotAlreadyEligible's blocking path.
    electedBodyFormModel = { findOne: jest.fn().mockReturnValue(q(null)) };
    electedBodyRowModel = { findOne: jest.fn().mockReturnValue(q(null)) };
    durModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn() };
    slbModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn() };
    bankAccountModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn() };
    for (const m of [durModel, slbModel, bankAccountModel]) m.find = findViaFindOne(m.findOne, 'ulb');
    unspentRowModel = { findOne: jest.fn().mockReturnValue(q({ eligibility: false })) };
    formJsonService = {
      findActiveByDesignYearAndFormId: jest.fn().mockResolvedValue({
        claimEligibility: { evaluator: { config: { rowEligibleValues: ['Constituted', '6th Schedule'] } } },
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RequestExemptionMohuaService,
        { provide: getModelToken(XviFcEligibilityExemption.name), useValue: exemptionModel },
        { provide: getModelToken(XviFcEligibilityExemptionFormLog.name), useValue: exemptionLogModel },
        { provide: getModelToken(XviFcAnnualAccount.name), useValue: annualAccountModel },
        { provide: getModelToken(XviFcSfcStatus.name), useValue: sfcStatusModel },
        { provide: getModelToken(ElectedUrbanLocalBodiesForm.name), useValue: electedBodyFormModel },
        { provide: getModelToken(ElectedUrbanLocalBodiesRow.name), useValue: electedBodyRowModel },
        { provide: getModelToken(XviFcDur.name), useValue: durModel },
        { provide: getModelToken(SlbForm.name), useValue: slbModel },
        { provide: getModelToken(XviFcBankAccount.name), useValue: bankAccountModel },
        { provide: getModelToken(XviFcUnspentStateFormRow.name), useValue: unspentRowModel },
        { provide: getConnectionToken(), useValue: connection },
        { provide: FormJsonService, useValue: formJsonService },
        { provide: RedisService, useValue: redis },
        { provide: ConfigService, useValue: { get: () => 'test' } },
      ],
    }).compile();

    service = module.get(RequestExemptionMohuaService);
  });

  describe("the State's ULB Eligibility check", () => {
    const key = mohuaUlbEligibilityCacheKey('test', String(stateId), String(yearId));

    it('is cleared after a decision made on its own commits, bumping its generation so no older build caches', async () => {
      await service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest');
      expect(redis.del).toHaveBeenCalledWith(key);
      expect(redis.incr).toHaveBeenCalledWith(`${key}:gen`);
      expect(session.commitTransaction.mock.invocationCallOrder[0]).toBeLessThan(redis.del.mock.invocationCallOrder[0]);

      redis.del.mockClear();
      await service.reject(requestId.toString(), 30, 'Not justified', mohuaUser, '127.0.0.1', 'jest');
      expect(redis.del).toHaveBeenCalledWith(key);
    });

    it("is left to the SO's approve or return inside its transaction, which clears it after commit", async () => {
      const soSession = makeSession();
      await service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest', soSession as never);
      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.incr).not.toHaveBeenCalled();
    });

    it('never fails the decision when Redis does', async () => {
      redis.del.mockRejectedValue(new Error('Redis down'));
      await expect(service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest')).resolves.toBeDefined();
    });

    it('does not wait for Redis: the decision answers while Redis hangs', async () => {
      const never = new Promise<never>(() => undefined);
      redis.del.mockReturnValue(never);
      redis.incr.mockReturnValue(never);
      await expect(service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest')).resolves.toBeDefined();
    });
  });

  describe('approve', () => {
    it('rejects a non-MoHUA/ADMIN caller before touching any model', async () => {
      const stateUser: AuthUser = { _id: 'u-1', role: UserRole.ADMIN, scope: Scope.STATE } as AuthUser;

      await expect(service.approve(requestId.toString(), 30, stateUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ForbiddenException,
      );
      expect(exemptionModel.findById).not.toHaveBeenCalled();
    });

    it('404s when the request document does not exist', async () => {
      exemptionModel.findById.mockReturnValue(q(null));

      await expect(service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('404s when no data[] entry matches the given formId', async () => {
      exemptionModel.findById.mockReturnValue(q(pendingDoc(30)));

      await expect(service.approve(requestId.toString(), 99, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('blocks (409, not 403) an entry that is not currently UNDER_REVIEW_BY_MOHUA, without starting a transaction', async () => {
      exemptionModel.findById.mockReturnValue(
        q(pendingDoc(30, { currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA })),
      );

      await expect(service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ConflictException,
      );
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    it('never writes to xvifc_annualaccounts - approving only flips the exemption entry itself', async () => {
      annualAccountModel.findOne.mockReturnValue(
        q({ _id: new Types.ObjectId(), form_status_id: FORM_STATUS.NOT_STARTED }),
      );

      await service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest');

      expect(annualAccountModel.findOne).toHaveBeenCalledWith(
        { ulb: ulbId, design_year: yearId, sectionType: 'audited' },
        { form_status_id: 1 },
      );
      expect(exemptionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: requestId, data: { $elemMatch: { formId: 30, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA } } },
        {
          $set: expect.objectContaining({
            'data.$.currentFormStatus': FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
            'data.$.mohuaRemarks': null,
          }),
        },
        { session },
      );
      expect(exemptionLogModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ action: 'APPROVED', formId: 30 })],
        { session },
      );
      expect(session.commitTransaction).toHaveBeenCalled();
      expect(session.abortTransaction).not.toHaveBeenCalled();
    });

    it('blocks with ConflictException when the entry was already decided by a racing call, without creating a log entry', async () => {
      exemptionModel.findOneAndUpdate.mockReturnValue(q(null));

      await expect(service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ConflictException,
      );
      expect(exemptionLogModel.create).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('approves fine when no Annual Accounts section document exists yet at all (nothing to check, nothing to create)', async () => {
      annualAccountModel.findOne.mockReturnValue(q(null));

      await service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest');

      expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('blocks with ConflictException, before ever starting a transaction, when the section already has real progress', async () => {
      annualAccountModel.findOne.mockReturnValue(
        q({ _id: new Types.ObjectId(), form_status_id: FORM_STATUS.UNDER_REVIEW_BY_STATE }),
      );

      await expect(service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ConflictException,
      );
      expect(connection.startSession).not.toHaveBeenCalled();
      expect(exemptionModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('skips the Annual Accounts eligibility check entirely for formId 23 (Elected Body is checked separately, by row eligibility)', async () => {
      exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));

      await service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest');

      expect(annualAccountModel.findOne).not.toHaveBeenCalled();
      expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    describe('target row eligibility (formId 23 / Elected Body)', () => {
      it('approves fine when no Elected Body form document exists yet (nothing uploaded)', async () => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));

        await service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest');

        expect(electedBodyRowModel.findOne).not.toHaveBeenCalled();
        expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
      });

      it('approves fine when the ULB has no row in the active dataset', async () => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q(null));

        await service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest');

        expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
      });

      it('approves fine when the ULB’s row is already "Not Constituted" (ineligible - the real use case)', async () => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: 'Not Constituted' }));

        await service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest');

        expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
        expect(session.commitTransaction).toHaveBeenCalled();
      });

      it('blocks with ConflictException, before starting a transaction, when the ULB’s row is already "Constituted"', async () => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: 'Constituted' }));

        await expect(service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
          ConflictException,
        );
        expect(exemptionModel.findOneAndUpdate).not.toHaveBeenCalled();
        expect(connection.startSession).not.toHaveBeenCalled();
      });

      it('approves a "Constituted" row whose term has ended (rowExpiry)', async () => {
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
        exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(
          q({ electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2020-01-01T00:00:00.000Z') }),
        );

        await service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest');

        expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
      });

      it('blocks with ConflictException when the ULB’s row is already "6th Schedule"', async () => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: '6th Schedule' }));

        await expect(service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
          ConflictException,
        );
      });

      it('reads rowEligibleValues live from the Elected Body formjson, not a hardcoded list', async () => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(23)));
        electedBodyFormModel.findOne.mockReturnValue(q({ activeDatasetVersion: 2 }));
        electedBodyRowModel.findOne.mockReturnValue(q({ electedBodyStatus: 'Some Future Value' }));
        formJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
          claimEligibility: { evaluator: { config: { rowEligibleValues: ['Some Future Value'] } } },
        });

        await expect(service.approve(requestId.toString(), 23, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
          ConflictException,
        );
      });
    });

    it('aborts the transaction and rethrows if a write fails', async () => {
      exemptionLogModel.create.mockRejectedValue(new Error('boom'));

      await expect(service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow('boom');
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('approves a whole-state (ulb: null) request fine when SFC Status has no real progress', async () => {
      exemptionModel.findById.mockReturnValue(q(pendingStateDoc(22)));

      await service.approve(requestId.toString(), 22, mohuaUser, '127.0.0.1', 'jest');

      // formId 22 isn't in AFS_SECTION_TYPE_BY_FORM_ID, so the Annual Accounts check never even
      // needs `ulb` to be non-null in the first place - it's checked against SFC Status instead.
      expect(annualAccountModel.findOne).not.toHaveBeenCalled();
      expect(sfcStatusModel.findOne).toHaveBeenCalledWith(
        { state: stateId, year: yearId, formType: 'SFC_STATUS', isDeleted: false },
        { currentFormStatus: 1 },
      );
      expect(exemptionLogModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ ulb: null, action: 'APPROVED', formId: 22 })],
        { session },
      );
      expect(session.commitTransaction).toHaveBeenCalled();
      expect(session.abortTransaction).not.toHaveBeenCalled();
    });

    it('blocks approving a whole-state (formId 22) request with ConflictException when SFC Status already has real progress', async () => {
      exemptionModel.findById.mockReturnValue(q(pendingStateDoc(22)));
      sfcStatusModel.findOne.mockReturnValue(q({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }));

      await expect(service.approve(requestId.toString(), 22, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ConflictException,
      );
      expect(exemptionModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    it('approves a whole-state (formId 22) request fine when SFC Status is still in an editable status', async () => {
      exemptionModel.findById.mockReturnValue(q(pendingStateDoc(22)));
      sfcStatusModel.findOne.mockReturnValue(q({ currentFormStatus: FORM_STATUS.IN_PROGRESS }));

      await service.approve(requestId.toString(), 22, mohuaUser, '127.0.0.1', 'jest');

      expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('never checks SFC Status for a per-ULB request (formId 30/31)', async () => {
      await service.approve(requestId.toString(), 30, mohuaUser, '127.0.0.1', 'jest');

      expect(sfcStatusModel.findOne).not.toHaveBeenCalled();
    });

    describe('DUR (36), SLB (32), PFMS (33)', () => {
      const cases: [string, number, () => { findOne: jest.Mock }][] = [
        ['DUR', 36, () => durModel],
        ['SLB', 32, () => slbModel],
        ['PFMS', 33, () => bankAccountModel],
      ];

      it.each(cases)('blocks approving %s once the ULB has submitted it', async (_name, formId, getModel) => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(formId)));
        getModel().findOne.mockReturnValue(q({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_STATE }));

        await expect(service.approve(requestId.toString(), formId, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
          ConflictException,
        );
        expect(exemptionModel.findOneAndUpdate).not.toHaveBeenCalled();
      });

      it.each(cases)('approves %s while the form is not started', async (_name, formId) => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(formId)));

        await service.approve(requestId.toString(), formId, mohuaUser, '127.0.0.1', 'jest');

        expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
        expect(annualAccountModel.findOne).not.toHaveBeenCalled();
      });

      it('reads PFMS by ULB alone (one record for all years)', async () => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(33)));

        await service.approve(requestId.toString(), 33, mohuaUser, '127.0.0.1', 'jest');

        expect(bankAccountModel.findOne).toHaveBeenCalledWith({ ulb: ulbId }, expect.anything());
      });
    });

    describe('Unspent balance (25)', () => {
      beforeEach(() => {
        exemptionModel.findById.mockReturnValue(q(pendingDoc(25)));
        formJsonService.findActiveByDesignYearAndFormId.mockResolvedValue({
          claimEligibility: {
            evaluator: {
              config: { rowStatusField: 'eligibility', rowEligibleValues: [true], defaultWhenNoRow: 'ELIGIBLE' },
            },
          },
        });
      });

      it('approves while the ULB still has an ineligible row', async () => {
        await service.approve(requestId.toString(), 25, mohuaUser, '127.0.0.1', 'jest');

        expect(exemptionModel.findOneAndUpdate).toHaveBeenCalled();
      });

      it('blocks once the State removed the row (no balance: already eligible)', async () => {
        unspentRowModel.findOne.mockReturnValue(q(null));

        await expect(service.approve(requestId.toString(), 25, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
          ConflictException,
        );
      });

      it('blocks once the row became eligible', async () => {
        unspentRowModel.findOne.mockReturnValue(q({ eligibility: true }));

        await expect(service.approve(requestId.toString(), 25, mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
          ConflictException,
        );
      });
    });
  });

  describe('reject', () => {
    it('requires a non-empty mohuaRemarks before touching any model', async () => {
      await expect(service.reject(requestId.toString(), 30, '   ', mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        BadRequestException,
      );
      expect(exemptionModel.findById).not.toHaveBeenCalled();
    });

    it('blocks an entry that is not currently UNDER_REVIEW_BY_MOHUA', async () => {
      exemptionModel.findById.mockReturnValue(q(pendingDoc(30, { currentFormStatus: FORM_STATUS.RETURNED_BY_MOHUA })));

      await expect(service.reject(requestId.toString(), 30, 'No.', mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ConflictException,
      );
    });

    it('updates only the exemption entry and its own log - never touches Annual Accounts at all', async () => {
      await service.reject(requestId.toString(), 30, 'Missing signature.', mohuaUser, '127.0.0.1', 'jest');

      expect(exemptionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: requestId, data: { $elemMatch: { formId: 30, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA } } },
        {
          $set: expect.objectContaining({
            'data.$.currentFormStatus': FORM_STATUS.RETURNED_BY_MOHUA,
            'data.$.mohuaRemarks': 'Missing signature.',
          }),
        },
        { session },
      );
      expect(exemptionLogModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ action: 'RETURNED', formId: 30, mohuaRemarks: 'Missing signature.' })],
        { session },
      );
      expect(annualAccountModel.findOne).not.toHaveBeenCalled();
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('blocks with ConflictException when the entry was already decided by a racing call, without creating a log entry', async () => {
      exemptionModel.findOneAndUpdate.mockReturnValue(q(null));

      await expect(service.reject(requestId.toString(), 30, 'No.', mohuaUser, '127.0.0.1', 'jest')).rejects.toThrow(
        ConflictException,
      );
      expect(exemptionLogModel.create).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('trims mohuaRemarks before persisting', async () => {
      await service.reject(requestId.toString(), 30, '  Needs another look.  ', mohuaUser, '127.0.0.1', 'jest');

      expect(exemptionModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        { $set: expect.objectContaining({ 'data.$.mohuaRemarks': 'Needs another look.' }) },
        expect.anything(),
      );
    });

    it('rejects a whole-state (ulb: null) request fine — same schema-nullability fix as approve', async () => {
      exemptionModel.findById.mockReturnValue(q(pendingStateDoc(22)));

      await service.reject(requestId.toString(), 22, 'Needs the extension order.', mohuaUser, '127.0.0.1', 'jest');

      expect(exemptionLogModel.create).toHaveBeenCalledWith(
        [expect.objectContaining({ ulb: null, action: 'RETURNED', formId: 22 })],
        { session },
      );
      expect(session.commitTransaction).toHaveBeenCalled();
    });
  });
});
