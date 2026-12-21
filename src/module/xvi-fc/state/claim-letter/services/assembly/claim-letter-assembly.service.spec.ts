import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { ClaimLetterAssemblyService } from './claim-letter-assembly.service';
import { ClaimLetterEligibilityService } from '../eligibility/claim-letter-eligibility.service';
import { ClaimLetterHistoryService } from '../history/claim-letter-history.service';
import { ClaimLetterFormJsonService } from '../form-json/claim-letter-form-json.service';
import { PmuUndoEligibilityService } from 'src/module/xvi-fc/common/services/pmu-undo-eligibility.service';
import { ClaimLetterBatch } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { ClaimLetterBatchUlb } from 'src/schemas/xvi-fc/state/claim-letter-batch-ulb.schema';
import { ClaimLetterUlbLock } from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import { State } from 'src/schemas/state.schema';
import { Year } from 'src/schemas/year.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import type { AuthUser } from 'src/module/auth/auth-user.interface';

/** Chainable Mongoose Query-like mock resolving to `value` once `.exec()` is called. */
function q<T>(value: T) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'lean', 'session']) chain[m] = jest.fn().mockReturnValue(chain);
  chain['exec'] = jest.fn().mockResolvedValue(value);
  return chain;
}

function duplicateKeyError(): Error & { code: number } {
  return Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
}

/** Another open transaction wrote the same key first. */
function writeConflictError(): Error & { code: number } {
  return Object.assign(new Error('WriteConflict'), { code: 112 });
}

/** `createDraft`/`updateDraft`/`abandonDraft` now map their raw doc through
 *  `mapClaimLetterBatchDocToSummary`, which reads `financialSummary` unconditionally — every mock
 *  doc that flows through as one of those methods' final return value needs this present. */
const zeroFinancialSummary = {
  totalInstallmentAllocation: 0,
  totalAlreadyAcknowledged: 0,
  totalClaimInProgress: 0,
  totalClaimInDraft: 0,
  availableToClaim: 0,
  selectedAllocation: 0,
  currentSelectedClaim: 0,
  remainingIfAcknowledged: 0,
};

describe('ClaimLetterAssemblyService', () => {
  const stateId = new Types.ObjectId();
  const yearId = new Types.ObjectId();
  const parentId = new Types.ObjectId();
  const ulbAId = new Types.ObjectId();
  const ulbBId = new Types.ObjectId();
  const rowId = new Types.ObjectId();
  const formDocId = new Types.ObjectId();

  const stateUser: AuthUser = {
    _id: new Types.ObjectId().toString(),
    role: 'STATE',
    scope: Scope.STATE,
    accessLevel: null,
    state: stateId.toString(),
  };

  let service: ClaimLetterAssemblyService;
  let session: {
    startTransaction: jest.Mock;
    commitTransaction: jest.Mock;
    inTransaction: jest.Mock;
    abortTransaction: jest.Mock;
    endSession: jest.Mock;
  };
  let connection: { startSession: jest.Mock };
  let batchModel: {
    findOne: jest.Mock;
    find: jest.Mock;
    countDocuments: jest.Mock;
    create: jest.Mock;
    findOneAndUpdate: jest.Mock;
    findById: jest.Mock;
    deleteOne: jest.Mock;
    updateOne: jest.Mock;
  };
  let batchUlbModel: { bulkWrite: jest.Mock; find: jest.Mock; aggregate: jest.Mock; deleteMany: jest.Mock };
  let lockModel: { insertMany: jest.Mock; find: jest.Mock; deleteMany: jest.Mock; updateMany: jest.Mock };
  let stateModel: { findById: jest.Mock };
  let yearModel: { findById: jest.Mock };
  let ulbModel: { find: jest.Mock };
  let eligibilityService: {
    evaluateStateLevelGate: jest.Mock;
    resolveDevolutionAllocations: jest.Mock;
    resolveUlbLevelEligibility: jest.Mock;
    resolveClaimedUlbBatches: jest.Mock;
    getClaimStatusBreakdown: jest.Mock;
  };
  let historyService: { recordTransition: jest.Mock };
  let formJsonConfigService: { loadClaimAmountConfig: jest.Mock; loadFormConfig: jest.Mock };
  /** formjson 26 `meta.maxClaimLetters` as the stubbed loadFormConfig reports it (ADR 0009). */
  let maxClaimLetters: number;

  const allocation = {
    allocatedAmount: 100,
    formDocumentId: formDocId.toString(),
    rowDocumentId: rowId.toString(),
    datasetVersion: 1,
  };

  function persistedChild(overrides: Record<string, unknown> = {}) {
    return {
      _id: new Types.ObjectId(),
      claimLetter: parentId,
      state: stateId,
      year: yearId,
      installment: 1,
      batchNumber: 1,
      version: 1,
      ulbId: ulbAId,
      ulbSnapshot: { name: 'Alpha ULB', censusCode: '111', sbCode: null },
      allocatedAmount: allocation.allocatedAmount,
      claimedAmount: 100,
      differenceAmount: 0,
      differencePercentageBasisPoints: 0,
      devolutionSource: {
        formDocumentId: formDocId,
        rowDocumentId: rowId,
        datasetVersion: 1,
        allocatedAmount: allocation.allocatedAmount,
        installment: 1,
      },
      eligibilitySources: [],
      ...overrides,
    };
  }

  function baseInput(overrides: Record<string, unknown> = {}) {
    return {
      stateId: stateId.toString(),
      yearId: yearId.toString(),
      installment: 1,
      ulbSelections: [{ ulbId: ulbAId.toString(), claimedAmount: 100 }],
      user: stateUser,
      ...overrides,
    };
  }

  /** ulbA and ulbB both resolve as known ULBs with an allocation, so only a lock can refuse them. */
  function bothUlbsValid() {
    ulbModel.find.mockReturnValue(
      q([
        { _id: ulbAId, name: 'Alpha ULB', censusCode: '111', sbCode: null },
        { _id: ulbBId, name: 'Beta ULB', censusCode: '222', sbCode: null },
      ]),
    );
    eligibilityService.resolveDevolutionAllocations.mockResolvedValue(
      new Map([
        [ulbAId.toString(), allocation],
        [ulbBId.toString(), allocation],
      ]),
    );
  }

  function parentDoc(overrides: Record<string, unknown> = {}) {
    return {
      _id: parentId,
      state: stateId,
      year: yearId,
      installment: 1,
      batchNumber: 1,
      version: 1,
      currentFormStatus: 2, // IN_PROGRESS
      assemblyStatus: 'READY',
      buildRequestId: 'build-1',
      revision: 0,
      isAbandoned: false,
      financialSummary: zeroFinancialSummary,
      ...overrides,
    };
  }

  beforeEach(async () => {
    session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      inTransaction: jest.fn().mockReturnValue(true),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    connection = { startSession: jest.fn().mockResolvedValue(session) };

    batchModel = {
      findOne: jest.fn().mockReturnValue(q(null)),
      find: jest.fn().mockReturnValue(q([])),
      countDocuments: jest.fn().mockReturnValue(q(0)),
      create: jest.fn().mockResolvedValue([{ _id: parentId, batchNumber: 1, version: 1 }]),
      findOneAndUpdate: jest.fn().mockReturnValue(
        q({
          _id: parentId,
          assemblyStatus: 'READY',
          batchNumber: 1,
          version: 1,
          financialSummary: zeroFinancialSummary,
        }),
      ),
      findById: jest.fn().mockReturnValue(q(null)),
      deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }),
      updateOne: jest.fn().mockResolvedValue(undefined),
    };
    batchUlbModel = {
      bulkWrite: jest.fn().mockResolvedValue({}),
      find: jest.fn().mockReturnValue(q([persistedChild()])),
      aggregate: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue([]) }),
      deleteMany: jest.fn().mockResolvedValue(undefined),
    };
    lockModel = {
      insertMany: jest.fn().mockResolvedValue(undefined),
      find: jest.fn().mockReturnValue(q([{ ulbId: ulbAId }])),
      deleteMany: jest.fn().mockResolvedValue(undefined),
      updateMany: jest.fn().mockResolvedValue(undefined),
    };
    stateModel = { findById: jest.fn().mockReturnValue(q({ code: 'KA' })) };
    yearModel = { findById: jest.fn().mockReturnValue(q({ year: '2026-27' })) };
    ulbModel = {
      find: jest.fn().mockReturnValue(q([{ _id: ulbAId, name: 'Alpha ULB', censusCode: '111', sbCode: null }])),
    };
    eligibilityService = {
      evaluateStateLevelGate: jest.fn().mockResolvedValue({ sources: [], passed: true }),
      resolveDevolutionAllocations: jest.fn().mockResolvedValue(new Map([[ulbAId.toString(), allocation]])),
      resolveUlbLevelEligibility: jest
        .fn()
        .mockResolvedValue({ perUlbEligible: new Map(), perUlbFailedCriteria: new Map(), perCriterion: [] }),
      // Read only after a failed lock write, to name the rows another claim holds.
      resolveClaimedUlbBatches: jest.fn().mockResolvedValue(new Map()),
      getClaimStatusBreakdown: jest.fn().mockResolvedValue({
        totalAlreadyAcknowledged: 0,
        totalClaimInProgress: 0,
        totalClaimInDraft: 0,
        availableToClaim: 100,
      }),
    };
    historyService = { recordTransition: jest.fn().mockResolvedValue(undefined) };
    // The production default: switch off, so the claim is the allocation.
    // create and edit read the whole config once (loadFormConfig); it follows the claim-amount stub, so a test
    // switching that stub switches both.
    maxClaimLetters = 3;
    formJsonConfigService = {
      loadClaimAmountConfig: jest.fn().mockResolvedValue({ editable: false, lowerPercent: 90, upperPercent: 110 }),
      loadFormConfig: jest.fn(),
    };
    formJsonConfigService.loadFormConfig.mockImplementation(async (yearIdArg: string) => {
      const claim = (await formJsonConfigService.loadClaimAmountConfig(yearIdArg)) as {
        editable: boolean;
        lowerPercent: number;
        upperPercent: number;
      };
      return {
        claimAmountEditable: claim.editable,
        varianceLowerPercent: claim.lowerPercent,
        varianceUpperPercent: claim.upperPercent,
        maxClaimLetters,
      };
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClaimLetterAssemblyService,
        { provide: getConnectionToken(), useValue: connection },
        { provide: getModelToken(ClaimLetterBatch.name), useValue: batchModel },
        { provide: getModelToken(ClaimLetterBatchUlb.name), useValue: batchUlbModel },
        { provide: getModelToken(ClaimLetterUlbLock.name), useValue: lockModel },
        { provide: getModelToken(State.name), useValue: stateModel },
        { provide: getModelToken(Year.name), useValue: yearModel },
        { provide: getModelToken(Ulb.name), useValue: ulbModel },
        { provide: ClaimLetterEligibilityService, useValue: eligibilityService },
        { provide: ClaimLetterHistoryService, useValue: historyService },
        { provide: ClaimLetterFormJsonService, useValue: formJsonConfigService },
        {
          provide: PmuUndoEligibilityService,
          useValue: { touchClaimUndoGuard: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();

    service = module.get<ClaimLetterAssemblyService>(ClaimLetterAssemblyService);
  });

  // ─── Access / validation guards (fail before any write) ────────────────────

  it('throws ForbiddenException for a STATE user requesting a different state', async () => {
    const otherStateUser: AuthUser = { ...stateUser, state: new Types.ObjectId().toString() };
    await expect(service.createDraft(baseInput({ user: otherStateUser }))).rejects.toThrow(ForbiddenException);
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it('throws BadRequestException for installment 2 before any write', async () => {
    await expect(service.createDraft(baseInput({ installment: 2 }))).rejects.toThrow(BadRequestException);
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it('rejects an empty ULB selection before any write', async () => {
    await expect(service.createDraft(baseInput({ ulbSelections: [] }))).rejects.toThrow(BadRequestException);
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it('rejects a duplicate ULB within one request before any write', async () => {
    await expect(
      service.createDraft(
        baseInput({
          ulbSelections: [
            { ulbId: ulbAId.toString(), claimedAmount: 100 },
            { ulbId: ulbAId.toString(), claimedAmount: 100 },
          ],
        }),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it("creates a draft while the State's other letters are drafts or under review (ADR 0009)", async () => {
    batchModel.find.mockReturnValueOnce(q([{ batchNumber: 1 }, { batchNumber: 2 }])); // allocateBatchNumber
    batchModel.create.mockResolvedValue([{ _id: parentId, batchNumber: 3, version: 1 }]);
    batchUlbModel.find.mockReturnValue(q([persistedChild({ batchNumber: 3 })]));

    await service.createDraft(baseInput());

    const [createArgs] = batchModel.create.mock.calls[0] as [Array<Record<string, unknown>>];
    expect(createArgs[0]).toMatchObject({ batchNumber: 3 });
  });

  it('takes places up to the formjson cap, not a fixed 3', async () => {
    maxClaimLetters = 5;
    batchModel.find.mockReturnValueOnce(q([{ batchNumber: 1 }, { batchNumber: 2 }, { batchNumber: 3 }]));
    batchModel.create.mockResolvedValue([{ _id: parentId, batchNumber: 4, version: 1 }]);
    batchUlbModel.find.mockReturnValue(q([persistedChild({ batchNumber: 4 })]));

    await service.createDraft(baseInput());

    const [createArgs] = batchModel.create.mock.calls[0] as [Array<Record<string, unknown>>];
    expect(createArgs[0]).toMatchObject({ batchNumber: 4 });
  });

  // ─── Idempotent retry (docs/adr/0001-idempotent-retry.md) ───────────────────

  it('returns the existing READY doc (mapped to a summary) when retried with the same buildRequestId', async () => {
    const readyDoc = { _id: parentId, assemblyStatus: 'READY', financialSummary: zeroFinancialSummary };
    batchModel.findOne.mockReturnValue(q(readyDoc));

    const result = await service.createDraft(baseInput({ buildRequestId: 'key-1' }));

    expect(result.claimLetterId).toBe(String(parentId));
    expect(connection.startSession).not.toHaveBeenCalled();
    expect(batchModel.findOne).toHaveBeenCalledWith({ buildRequestId: 'key-1', state: stateId });
  });

  it("scopes the idempotent-retry lookup to the requesting state, never returning another state's batch", async () => {
    // A buildRequestId collision belonging to a DIFFERENT state must never resolve — the query
    // itself is state-scoped, so a real (non-mocked) DB would simply find nothing here.
    batchModel.findOne.mockReturnValue(q(null));

    await service.createDraft(baseInput({ buildRequestId: 'key-shared-across-states' }));

    expect(batchModel.findOne).toHaveBeenCalledWith({
      buildRequestId: 'key-shared-across-states',
      state: stateId,
    });
    // Falls through to the normal reservation path since no doc matched this state.
    expect(connection.startSession).toHaveBeenCalled();
  });

  it('throws ConflictException when retried with a buildRequestId whose build is still in progress or failed', async () => {
    batchModel.findOne.mockReturnValue(q({ _id: parentId, assemblyStatus: 'BUILDING' }));

    await expect(service.createDraft(baseInput({ buildRequestId: 'key-1' }))).rejects.toThrow(
      'This claim letter is still being created. Please wait a moment, then try again.',
    );
  });

  it('does not check for an existing build when no buildRequestId is supplied', async () => {
    await service.createDraft(baseInput());
    expect(batchModel.findOne).not.toHaveBeenCalled();
  });

  // ─── Step 1-2: batch-number allocation + lock acquisition ──────────────────

  it('names the first letter in a slot without an -R suffix', async () => {
    await service.createDraft(baseInput());

    const [createArgs] = batchModel.create.mock.calls[0] as [Array<Record<string, unknown>>];
    expect(createArgs[0]).toMatchObject({ batchNumber: 1, resubmissionNumber: 0, fileBaseName: 'CF_KA_2026-27_1-1' });
  });

  it("numbers a letter built in a slot returned letters held, counting only that slot's returned letters", async () => {
    batchModel.countDocuments.mockReturnValue(q(2));

    await service.createDraft(baseInput());

    expect(batchModel.countDocuments).toHaveBeenCalledWith(
      expect.objectContaining({
        installment: 1,
        batchNumber: 1,
        isAbandoned: true,
        currentFormStatus: { $in: [16, 6] },
      }),
    );
    const [createArgs] = batchModel.create.mock.calls[0] as [Array<Record<string, unknown>>];
    expect(createArgs[0]).toMatchObject({ resubmissionNumber: 2, fileBaseName: 'CF_KA_2026-27_1-1-R2' });
  });

  it('throws ConflictException when all 3 batch slots are genuinely live (nothing to reclaim)', async () => {
    batchModel.find
      .mockReturnValueOnce(q([{ batchNumber: 1 }, { batchNumber: 2 }, { batchNumber: 3 }])) // allocateBatchNumber
      .mockReturnValue(q([])); // reclaim scan's own slot-occupancy check finds nothing BUILDING
    lockModel.find.mockReturnValue(q([])); // no lock conflict in play for this scenario

    await expect(service.createDraft(baseInput())).rejects.toThrow(
      'All 3 claim letters for this installment are in use. A letter that is discarded or returned frees its place.',
    );
    expect(session.abortTransaction).toHaveBeenCalled();
    expect(session.commitTransaction).not.toHaveBeenCalled();
    // Nothing reclaimable -> no cleanup, no wasted second attempt.
    expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
    expect(batchModel.create).not.toHaveBeenCalled();
    // A slot conflict names no ULB rows.
    expect(eligibilityService.resolveClaimedUlbBatches).not.toHaveBeenCalled();
  });

  it('reclaims a stale BUILDING parent occupying a batch slot and succeeds on retry', async () => {
    const staleOwnerId = new Types.ObjectId();
    let reclaimed = false;
    batchModel.find.mockImplementation((filter: Record<string, unknown>) => {
      if (filter['_id']) {
        // reclaimBlockingStaleBuilds's staleCandidates query, keyed by the candidate _id set.
        reclaimed = true;
        return q([{ _id: staleOwnerId, buildRequestId: 'stale-build-req' }]);
      }
      if (filter['assemblyStatus'] === 'BUILDING') {
        // reclaimBlockingStaleBuilds's own slot-occupancy scan.
        return q(reclaimed ? [] : [{ _id: staleOwnerId }]);
      }
      // allocateBatchNumber: 1st attempt sees all 3 slots "used" (one is the stale row); 2nd
      // attempt (after reclaim removed it) sees only 2 genuinely-live slots and picks the 3rd.
      return q(
        reclaimed
          ? [{ batchNumber: 1 }, { batchNumber: 2 }]
          : [{ batchNumber: 1 }, { batchNumber: 2 }, { batchNumber: 3 }],
      );
    });
    lockModel.find.mockImplementation((filter: Record<string, unknown>) =>
      // assertLocksPresent's later verification call (claimLetter-scoped) still needs the real
      // lock; only the reclaim scan's lockOwners query (ulbId-scoped) sees no contention here.
      filter['claimLetter'] ? q([{ ulbId: ulbAId }]) : q([]),
    );

    const result = await service.createDraft(baseInput());

    expect(result.claimLetterId).toBe(String(parentId));
    expect(batchModel.deleteOne).toHaveBeenCalledWith(
      { _id: staleOwnerId, assemblyStatus: 'BUILDING' },
      expect.anything(),
    );
  });

  it('surfaces a clear conflict when a concurrent request already took this batch slot (never retried)', async () => {
    batchModel.create.mockRejectedValue(duplicateKeyError());

    await expect(service.createDraft(baseInput())).rejects.toThrow(/batch slot/i);
    expect(session.abortTransaction).toHaveBeenCalled();
    expect(session.commitTransaction).not.toHaveBeenCalled();
    // Proven always-fresh-contention (never a stale row) -> no reclaim scan is ever entered, and
    // no retry is attempted, for this specific conflict.
    expect(batchModel.create).toHaveBeenCalledTimes(1);
    expect(batchModel.find).toHaveBeenCalledTimes(1);
  });

  it('surfaces a clear conflict — and rolls back the parent — when a selected ULB is locked by a live (non-stale) claim', async () => {
    const liveOwnerId = new Types.ObjectId();
    lockModel.insertMany.mockRejectedValue(duplicateKeyError());
    lockModel.find.mockReturnValue(q([{ ulbId: ulbAId, claimLetter: liveOwnerId }]));

    await expect(service.createDraft(baseInput())).rejects.toThrow(/already locked/i);
    expect(session.abortTransaction).toHaveBeenCalled();
    expect(session.commitTransaction).not.toHaveBeenCalled();
    // A lock owner was found, but batchModel.find's default (empty) means it isn't a stale
    // BUILDING row -> nothing reclaimed, no wasted second attempt.
    expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
    expect(lockModel.insertMany).toHaveBeenCalledTimes(1);
  });

  it('names the request rows another live claim holds, so the page can drop them', async () => {
    bothUlbsValid();
    lockModel.insertMany.mockRejectedValue(duplicateKeyError());
    lockModel.find.mockReturnValue(q([{ ulbId: ulbBId, claimLetter: new Types.ObjectId() }]));
    eligibilityService.resolveClaimedUlbBatches.mockResolvedValue(
      new Map([[ulbBId.toString(), { batchNumber: 2, resubmissionNumber: 0, statusLabel: 'In Progress' }]]),
    );

    let thrown: ConflictException | undefined;
    try {
      await service.createDraft(
        baseInput({
          ulbSelections: [
            { ulbId: ulbAId.toString(), claimedAmount: 100 },
            { ulbId: ulbBId.toString(), claimedAmount: 100 },
          ],
        }),
      );
    } catch (err) {
      thrown = err as ConflictException;
    }

    expect(thrown).toBeInstanceOf(ConflictException);
    expect(thrown?.getResponse()).toEqual({
      message: "1 selected ULB can't be claimed in the current batch: 222.",
      code: 'CLAIM_LETTER_ULBS_REJECTED',
      errors: {
        'ulbSelections.1.ulbId': [
          { field: 'ulbId', code: 'IN_ANOTHER_CLAIM', message: 'Already in Claim Letter 2 (In Progress).' },
        ],
      },
    });
    // The draft's transaction was aborted, so no lock of its own is left to exclude.
    expect(eligibilityService.resolveClaimedUlbBatches).toHaveBeenCalledWith(
      stateId.toString(),
      yearId.toString(),
      1,
      undefined,
    );
  });

  it('keeps the plain conflict when the lock was released before it could be named', async () => {
    lockModel.insertMany.mockRejectedValue(duplicateKeyError());
    lockModel.find.mockReturnValue(q([{ ulbId: ulbAId, claimLetter: new Types.ObjectId() }]));

    await expect(service.createDraft(baseInput())).rejects.toThrow(
      'One or more selected ULBs are already locked in another active claim.',
    );
  });

  it('keeps the plain 409 when naming the locked rows fails', async () => {
    lockModel.insertMany.mockRejectedValue(duplicateKeyError());
    lockModel.find.mockReturnValue(q([{ ulbId: ulbAId, claimLetter: new Types.ObjectId() }]));
    eligibilityService.resolveClaimedUlbBatches.mockRejectedValue(new Error('lookup down'));

    const thrown = await service.createDraft(baseInput()).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(ConflictException);
    expect((thrown as ConflictException).message).toBe(
      'One or more selected ULBs are already locked in another active claim.',
    );
  });

  it('treats a WriteConflict on the lock insert as a lock conflict (409), not a 500', async () => {
    lockModel.insertMany.mockRejectedValue(writeConflictError());
    lockModel.find.mockReturnValue(q([{ ulbId: ulbAId, claimLetter: new Types.ObjectId() }]));

    await expect(service.createDraft(baseInput())).rejects.toThrow(
      'One or more selected ULBs are already locked in another active claim.',
    );
  });

  it('treats a WriteConflict on the slot insert as a slot just taken', async () => {
    batchModel.create.mockRejectedValue(writeConflictError());

    await expect(service.createDraft(baseInput())).rejects.toThrow(/batch slot/i);
  });

  it('reclaims a stale lock owner and succeeds on retry', async () => {
    const staleOwnerId = new Types.ObjectId();
    lockModel.insertMany.mockRejectedValueOnce(duplicateKeyError()); // 1st attempt conflicts; retry succeeds
    lockModel.find.mockReturnValue(q([{ ulbId: ulbAId, claimLetter: staleOwnerId }]));
    batchModel.find.mockImplementation((filter: Record<string, unknown>) => {
      if (filter['assemblyStatus'] === 'BUILDING' && filter['createdAt']) {
        return q([{ _id: staleOwnerId, buildRequestId: 'stale-build-req' }]);
      }
      return q([]); // allocateBatchNumber (both attempts) and the slot-occupancy scan
    });

    const result = await service.createDraft(baseInput());

    expect(result.claimLetterId).toBe(String(parentId));
    expect(batchUlbModel.deleteMany).toHaveBeenCalledWith({ claimLetter: staleOwnerId }, expect.anything());
    expect(lockModel.deleteMany).toHaveBeenCalledWith(
      { claimLetter: staleOwnerId, buildRequestId: 'stale-build-req' },
      expect.anything(),
    );
    expect(batchModel.deleteOne).toHaveBeenCalledWith(
      { _id: staleOwnerId, assemblyStatus: 'BUILDING' },
      expect.anything(),
    );
    expect(lockModel.insertMany).toHaveBeenCalledTimes(2);
  });

  it('reclaims a stale lock owner but still fails when another requested ULB is genuinely locked by a live claim', async () => {
    const staleOwnerId = new Types.ObjectId();
    const liveOwnerId = new Types.ObjectId();
    bothUlbsValid();
    eligibilityService.resolveClaimedUlbBatches.mockResolvedValue(
      new Map([[ulbBId.toString(), { batchNumber: 2, resubmissionNumber: 0, statusLabel: 'In Progress' }]]),
    );
    lockModel.insertMany.mockRejectedValue(duplicateKeyError()); // every attempt still conflicts (ulbBId is live)
    lockModel.find.mockReturnValue(
      q([
        { ulbId: ulbAId, claimLetter: staleOwnerId },
        { ulbId: ulbBId, claimLetter: liveOwnerId },
      ]),
    );
    batchModel.find.mockImplementation((filter: Record<string, unknown>) => {
      if (filter['assemblyStatus'] === 'BUILDING' && filter['createdAt']) {
        return q([{ _id: staleOwnerId, buildRequestId: 'stale-build-req' }]);
      }
      return q([]);
    });

    const thrown = await service
      .createDraft(
        baseInput({
          ulbSelections: [
            { ulbId: ulbAId.toString(), claimedAmount: 100 },
            { ulbId: ulbBId.toString(), claimedAmount: 100 },
          ],
        }),
      )
      .catch((err: unknown) => err);

    // The retry's conflict is named row by row too.
    expect(thrown).toBeInstanceOf(ConflictException);
    expect((thrown as ConflictException).getResponse()).toMatchObject({
      message: "1 selected ULB can't be claimed in the current batch: 222.",
      errors: {
        'ulbSelections.1.ulbId': [{ code: 'IN_ANOTHER_CLAIM', message: 'Already in Claim Letter 2 (In Progress).' }],
      },
    });
    // The stale owner's artifacts were cleaned up even though the request overall still failed —
    // reclaim isn't all-or-nothing.
    expect(batchUlbModel.deleteMany).toHaveBeenCalledWith({ claimLetter: staleOwnerId }, expect.anything());
    expect(batchModel.deleteOne).toHaveBeenCalledWith(
      { _id: staleOwnerId, assemblyStatus: 'BUILDING' },
      expect.anything(),
    );
    // Exactly one retry — the initial attempt plus one retry, never a loop.
    expect(lockModel.insertMany).toHaveBeenCalledTimes(2);
  });

  it('acquires locks in deterministic (sorted) order regardless of request order', async () => {
    const [smaller, larger] = [ulbAId.toString(), ulbBId.toString()].sort();
    ulbModel.find.mockReturnValue(
      q([
        { _id: new Types.ObjectId(smaller), name: 'A', censusCode: '1', sbCode: null },
        { _id: new Types.ObjectId(larger), name: 'B', censusCode: '2', sbCode: null },
      ]),
    );
    eligibilityService.resolveDevolutionAllocations.mockResolvedValue(
      new Map([
        [smaller, allocation],
        [larger, allocation],
      ]),
    );
    batchUlbModel.find.mockReturnValue(
      q([
        persistedChild({ ulbId: new Types.ObjectId(smaller) }),
        persistedChild({ ulbId: new Types.ObjectId(larger) }),
      ]),
    );
    lockModel.find.mockReturnValue(q([{ ulbId: new Types.ObjectId(smaller) }, { ulbId: new Types.ObjectId(larger) }]));

    // Reversed request order — descending instead of ascending.
    await service.createDraft(
      baseInput({
        ulbSelections: [
          { ulbId: larger, claimedAmount: 100 },
          { ulbId: smaller, claimedAmount: 100 },
        ],
      }),
    );

    const [insertedLocks] = lockModel.insertMany.mock.calls[0] as [Array<{ ulbId: Types.ObjectId }>];
    expect(insertedLocks.map((l) => l.ulbId.toString())).toEqual([smaller, larger]);
  });

  // ─── Step 3: eligibility / allocation / variance validation ─────────────────

  it('throws BadRequestException before reserving anything when the state-level gate fails', async () => {
    eligibilityService.evaluateStateLevelGate.mockResolvedValue({
      sources: [{ result: 'FAILED', reasonCode: 'FORM_STATUS_2_NOT_ACCEPTED' }],
      passed: false,
    });

    await expect(service.createDraft(baseInput())).rejects.toThrow(BadRequestException);
    // Validated before reserving, so there is no slot, lock or parent to roll back.
    expect(connection.startSession).not.toHaveBeenCalled();
    // Short-circuit: resolveUlbLevelEligibility (the heaviest fetch — a bulk find per
    // ULB-bulk-evaluable source) must never run once the state gate has already failed.
    expect(eligibilityService.resolveUlbLevelEligibility).not.toHaveBeenCalled();
  });

  it('throws BadRequestException before reserving anything when a selected ULB has no Devolution allocation', async () => {
    eligibilityService.resolveDevolutionAllocations.mockResolvedValue(new Map());

    await expect(service.createDraft(baseInput())).rejects.toThrow(BadRequestException);
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it('throws BadRequestException before reserving anything when a selected ULB fails a new per-ULB criterion (SLB, Annual Accounts, etc.)', async () => {
    eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
      perUlbFailedCriteria: new Map(),
      perCriterion: [],
      perUlbEligible: new Map([[ulbAId.toString(), false]]),
    });

    await expect(service.createDraft(baseInput())).rejects.toThrow(BadRequestException);
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it('identifies an invalid ULB by censusCode in the error message, not its raw Mongo id', async () => {
    let thrown: BadRequestException | undefined;
    try {
      await service.createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString(), claimedAmount: 200 }] }));
    } catch (err) {
      thrown = err as BadRequestException;
    }
    expect(thrown?.message).toContain('111');
    expect(thrown?.message).not.toContain(ulbAId.toString());
  });

  it('names each refused request row, ULB or amount, under CLAIM_LETTER_ULBS_REJECTED', async () => {
    ulbModel.find.mockReturnValue(
      q([
        { _id: ulbAId, name: 'Alpha ULB', censusCode: '111', sbCode: null },
        { _id: ulbBId, name: 'Beta ULB', censusCode: '222', sbCode: null },
      ]),
    );
    eligibilityService.resolveDevolutionAllocations.mockResolvedValue(
      new Map([
        [ulbAId.toString(), allocation],
        [ulbBId.toString(), allocation],
      ]),
    );
    eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
      perUlbFailedCriteria: new Map([
        [
          ulbBId.toString(),
          [{ type: 'AA', label: 'Audited Accounts', shortLabel: 'AA', status: FORM_STATUS.APPROVED_BY_STATE }],
        ],
      ]),
      perCriterion: [],
      perUlbEligible: new Map([[ulbBId.toString(), false]]),
    });

    let thrown: BadRequestException | undefined;
    try {
      await service.createDraft(
        baseInput({
          ulbSelections: [
            { ulbId: ulbAId.toString(), claimedAmount: 200 }, // amount differs from the allocation
            { ulbId: ulbBId.toString() }, // no longer eligible
          ],
        }),
      );
    } catch (err) {
      thrown = err as BadRequestException;
    }

    expect(thrown).toBeInstanceOf(BadRequestException);
    expect(thrown?.getResponse()).toEqual({
      message: "2 selected ULBs can't be claimed in the current batch: 111, 222.",
      code: 'CLAIM_LETTER_ULBS_REJECTED',
      errors: {
        'ulbSelections.0.claimedAmount': [
          {
            field: 'claimedAmount',
            code: 'INVALID_CLAIMED_AMOUNT',
            message: 'This claim amount is not allowed for this ULB.',
          },
        ],
        'ulbSelections.1.ulbId': [
          { field: 'ulbId', code: 'INELIGIBLE', message: 'Audited Accounts under review by MoHUA.' },
        ],
      },
    });
  });

  it('names locked rows in the same refusal as ineligible ones, and reserves nothing', async () => {
    ulbModel.find.mockReturnValue(
      q([
        { _id: ulbAId, name: 'Alpha ULB', censusCode: '111', sbCode: null },
        { _id: ulbBId, name: 'Beta ULB', censusCode: '222', sbCode: null },
      ]),
    );
    // ulbA has no allocation (ineligible); ulbB is valid, but another claim holds it.
    eligibilityService.resolveDevolutionAllocations.mockResolvedValue(new Map([[ulbBId.toString(), allocation]]));
    eligibilityService.resolveClaimedUlbBatches.mockResolvedValue(
      new Map([[ulbBId.toString(), { batchNumber: 2, resubmissionNumber: 0, statusLabel: 'In Progress' }]]),
    );

    const thrown = await service
      .createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString() }, { ulbId: ulbBId.toString() }] }))
      .catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(BadRequestException);
    expect((thrown as BadRequestException).getResponse()).toEqual({
      message: "2 selected ULBs can't be claimed in the current batch: 111, 222.",
      code: 'CLAIM_LETTER_ULBS_REJECTED',
      errors: {
        'ulbSelections.0.ulbId': [
          { field: 'ulbId', code: 'INELIGIBLE', message: 'No ULB-wise allocation for this ULB.' },
        ],
        'ulbSelections.1.ulbId': [
          { field: 'ulbId', code: 'IN_ANOTHER_CLAIM', message: 'Already in Claim Letter 2 (In Progress).' },
        ],
      },
    });
    // A create has no locks of its own yet.
    expect(eligibilityService.resolveClaimedUlbBatches).toHaveBeenCalledWith(
      stateId.toString(),
      yearId.toString(),
      1,
      undefined,
    );
    expect(connection.startSession).not.toHaveBeenCalled();
  });

  it('gives a row both ineligible and in another letter only the letter, and counts it once', async () => {
    bothUlbsValid();
    eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
      perUlbFailedCriteria: new Map(),
      perCriterion: [],
      perUlbEligible: new Map([[ulbBId.toString(), false]]),
    });
    eligibilityService.resolveClaimedUlbBatches.mockResolvedValue(
      new Map([[ulbBId.toString(), { batchNumber: 1, resubmissionNumber: 1, statusLabel: 'Under Review by SO' }]]),
    );

    const thrown = await service
      .createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString() }, { ulbId: ulbBId.toString() }] }))
      .catch((err: unknown) => err);

    expect((thrown as BadRequestException).getResponse()).toEqual({
      message: "1 selected ULB can't be claimed in the current batch: 222.",
      code: 'CLAIM_LETTER_ULBS_REJECTED',
      errors: {
        'ulbSelections.1.ulbId': [
          { field: 'ulbId', code: 'IN_ANOTHER_CLAIM', message: 'Already in Claim Letter 1-R1 (Under Review by SO).' },
        ],
      },
    });
  });

  it('still refuses the ineligible rows when the lock lookup fails', async () => {
    eligibilityService.resolveDevolutionAllocations.mockResolvedValue(new Map());
    eligibilityService.resolveClaimedUlbBatches.mockRejectedValue(new Error('lookup down'));

    await expect(service.createDraft(baseInput())).rejects.toThrow(
      "1 selected ULB can't be claimed in the current batch: 111.",
    );
  });

  it('runs no lock lookup for a valid selection', async () => {
    await service.createDraft(baseInput());
    expect(eligibilityService.resolveClaimedUlbBatches).not.toHaveBeenCalled();
  });

  it('fetches formjson 26 via ClaimLetterFormJsonService exactly once per prepareChildren invocation', async () => {
    await service.createDraft(baseInput());
    expect(formJsonConfigService.loadFormConfig).toHaveBeenCalledTimes(1);
    expect(formJsonConfigService.loadFormConfig).toHaveBeenCalledWith(yearId.toString());
  });

  describe('claim-amount switch off (claim = allocation)', () => {
    function insertedChild(): Record<string, unknown> {
      const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [{ insertOne: { document: Record<string, unknown> } }[]];
      return ops[0].insertOne.document;
    }

    it('stores the allocation as the claim, with zero difference, when no amount is sent', async () => {
      await service.createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString() }] }));

      expect(insertedChild()).toEqual(
        expect.objectContaining({
          allocatedAmount: 100,
          claimedAmount: 100,
          differenceAmount: 0,
          differencePercentageBasisPoints: 0,
        }),
      );
    });

    it('accepts a sent amount equal to the allocation', async () => {
      await service.createDraft(baseInput());
      expect(insertedChild()['claimedAmount']).toBe(100);
    });

    it('rejects a sent amount that differs from the allocation, even inside the old ±10% band', async () => {
      await expect(
        service.createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString(), claimedAmount: 105 }] })),
      ).rejects.toThrow(/111/);
      expect(batchUlbModel.bulkWrite).not.toHaveBeenCalled();
      expect(connection.startSession).not.toHaveBeenCalled();
    });
  });

  describe('claim-amount switch on (editable within the band)', () => {
    beforeEach(() => {
      formJsonConfigService.loadClaimAmountConfig.mockResolvedValue({
        editable: true,
        lowerPercent: 90,
        upperPercent: 110,
      });
    });

    it('stores a sent amount inside the band', async () => {
      batchUlbModel.find.mockReturnValue(q([persistedChild({ claimedAmount: 105 })]));
      await service.createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString(), claimedAmount: 105 }] }));

      const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [{ insertOne: { document: Record<string, unknown> } }[]];
      expect(ops[0].insertOne.document).toEqual(
        expect.objectContaining({ claimedAmount: 105, differenceAmount: 5, differencePercentageBasisPoints: 500 }),
      );
    });

    it('throws BadRequestException before reserving anything when a claimed amount is outside the ±10% band', async () => {
      await expect(
        service.createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString(), claimedAmount: 200 }] })),
      ).rejects.toThrow(BadRequestException);
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    it('rejects a selection without an amount', async () => {
      await expect(service.createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString() }] }))).rejects.toThrow(
        BadRequestException,
      );
    });

    it('gates against a configured non-default variance band rather than the hardcoded 90/110', async () => {
      formJsonConfigService.loadClaimAmountConfig.mockResolvedValue({
        editable: true,
        lowerPercent: 100,
        upperPercent: 100,
      });

      // allocation is 100; a claim of 105 is within the default 90-110 band but outside a 100-100 band.
      await expect(
        service.createDraft(baseInput({ ulbSelections: [{ ulbId: ulbAId.toString(), claimedAmount: 105 }] })),
      ).rejects.toThrow(BadRequestException);
    });
  });

  it('inserts children in chunks, never one giant array (chunk-boundary correctness)', async () => {
    const selections = Array.from({ length: 201 }, () => ({
      ulbId: new Types.ObjectId().toString(),
      claimedAmount: 100,
    }));
    const ulbDocs = selections.map((s) => ({
      _id: new Types.ObjectId(s.ulbId),
      name: 'X',
      censusCode: null,
      sbCode: null,
    }));
    ulbModel.find.mockReturnValue(q(ulbDocs));
    const allocMap = new Map(selections.map((s) => [s.ulbId, allocation]));
    eligibilityService.resolveDevolutionAllocations.mockResolvedValue(allocMap);
    batchUlbModel.find.mockReturnValue(
      q(selections.map((s) => persistedChild({ ulbId: new Types.ObjectId(s.ulbId) }))),
    );
    lockModel.find.mockReturnValue(q(selections.map((s) => ({ ulbId: new Types.ObjectId(s.ulbId) }))));

    await service.createDraft(baseInput({ ulbSelections: selections }));

    // 201 children at a 200-chunk size -> 2 bulkWrite calls.
    expect(batchUlbModel.bulkWrite).toHaveBeenCalledTimes(2);
  });

  it('builds each child document with every field required by the schema, including the nested devolutionSource.allocatedAmount', async () => {
    await service.createDraft(baseInput());

    const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [
      Array<{ insertOne: { document: Record<string, unknown> } }>,
    ];
    const document = ops[0].insertOne.document;
    const devolutionSource = document['devolutionSource'] as Record<string, unknown>;

    expect(devolutionSource['allocatedAmount']).toBe(allocation.allocatedAmount);
    expect(devolutionSource['formDocumentId']).toBeDefined();
    expect(devolutionSource['rowDocumentId']).toBeDefined();
    expect(devolutionSource['datasetVersion']).toBe(allocation.datasetVersion);
    expect(devolutionSource['installment']).toBe(1);
  });

  it('freezes real per-ULB row evidence onto eligibilitySources for a FORM_AND_ROW source, instead of []', async () => {
    const electedBodyFormJsonId = new Types.ObjectId();
    const electedBodyFormDocId = new Types.ObjectId();
    const electedBodyRowId = new Types.ObjectId();
    const electedBodySource = {
      formId: 23,
      formJsonId: electedBodyFormJsonId.toString(),
      ruleVersion: 1,
      formType: 'ELECTED_BODY',
      ownerLevel: 'STATE',
      evaluationLevel: 'FORM_AND_ROW',
      formDocumentId: electedBodyFormDocId.toString(),
      statusAtEvaluation: 7,
      result: 'PASSED',
      reasonCode: 'FORM_STATUS_ACCEPTED',
      evidence: {
        evidenceVersion: 1,
        resolvedFormStatus: 7,
        acceptedFormStatuses: [5, 7],
        sourceFormDocumentId: electedBodyFormDocId.toString(),
        evaluatedAt: new Date().toISOString(),
      },
    };
    eligibilityService.evaluateStateLevelGate.mockResolvedValue({ sources: [electedBodySource], passed: true });
    eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
      perUlbFailedCriteria: new Map(),
      perCriterion: [],
      perUlbEligible: new Map([[ulbAId.toString(), true]]),
      rowEvidenceByFormId: new Map([
        [
          23,
          new Map([
            [
              ulbAId.toString(),
              {
                bucket: 'ELIGIBLE',
                rowDocumentId: electedBodyRowId.toString(),
                rowStatusAtEvaluation: 7,
                datasetVersion: 4,
              },
            ],
          ]),
        ],
      ]),
    });

    await service.createDraft(baseInput());

    const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [
      Array<{ insertOne: { document: Record<string, unknown> } }>,
    ];
    const eligibilitySources = ops[0].insertOne.document['eligibilitySources'] as Record<string, unknown>[];

    expect(eligibilitySources).toHaveLength(1);
    expect(eligibilitySources[0]).toMatchObject({
      formId: 23,
      formDocumentId: electedBodyFormDocId,
      rowDocumentId: electedBodyRowId,
      statusAtEvaluation: 7,
      rowStatusAtEvaluation: 7,
      datasetVersion: 4,
      result: 'PASSED',
      reasonCode: 'ROW_STATUS_ACCEPTED',
    });
  });

  it('freezes rowDocumentId: null with reasonCode ROW_DEFAULT_NO_ROW when a ULB has no row evidence for a FORM_AND_ROW source', async () => {
    const electedBodyFormJsonId = new Types.ObjectId();
    const electedBodyFormDocId = new Types.ObjectId();
    const electedBodySource = {
      formId: 23,
      formJsonId: electedBodyFormJsonId.toString(),
      ruleVersion: 1,
      formType: 'ELECTED_BODY',
      ownerLevel: 'STATE',
      evaluationLevel: 'FORM_AND_ROW',
      formDocumentId: electedBodyFormDocId.toString(),
      statusAtEvaluation: 7,
      result: 'PASSED',
      reasonCode: 'FORM_STATUS_ACCEPTED',
      evidence: {
        evidenceVersion: 1,
        resolvedFormStatus: 7,
        acceptedFormStatuses: [5, 7],
        sourceFormDocumentId: electedBodyFormDocId.toString(),
        evaluatedAt: new Date().toISOString(),
      },
    };
    eligibilityService.evaluateStateLevelGate.mockResolvedValue({ sources: [electedBodySource], passed: true });
    eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
      perUlbFailedCriteria: new Map(),
      perCriterion: [],
      perUlbEligible: new Map([[ulbAId.toString(), true]]),
      rowEvidenceByFormId: new Map([[23, new Map()]]), // no entry for ulbA — defaultWhenNoRow applied
    });

    await service.createDraft(baseInput());

    const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [
      Array<{ insertOne: { document: Record<string, unknown> } }>,
    ];
    const eligibilitySources = ops[0].insertOne.document['eligibilitySources'] as Record<string, unknown>[];

    expect(eligibilitySources[0]).toMatchObject({
      rowDocumentId: null,
      rowStatusAtEvaluation: null,
      result: 'PASSED',
      reasonCode: 'ROW_DEFAULT_NO_ROW',
    });
  });

  it('freezes an Entire State exemption without a source document, with the exemption status', async () => {
    const exemptionId = new Types.ObjectId();
    const sfcSource = {
      formId: 22,
      formJsonId: new Types.ObjectId().toString(),
      ruleVersion: 1,
      formType: 'SFC_STATUS',
      ownerLevel: 'STATE',
      evaluationLevel: 'FORM',
      formDocumentId: null,
      statusAtEvaluation: null,
      result: 'EXEMPTED',
      exemptionId: exemptionId.toString(),
      exemptionStatus: 5,
      reasonCode: 'DISCRETIONARY_EXEMPTION_PENDING',
      evidence: {
        evidenceVersion: 1,
        resolvedFormStatus: null,
        acceptedFormStatuses: [5, 7],
        sourceFormDocumentId: null,
        evaluatedAt: new Date().toISOString(),
      },
    };
    eligibilityService.evaluateStateLevelGate.mockResolvedValue({ sources: [sfcSource], passed: true });

    await service.createDraft(baseInput());

    const [, update] = batchModel.findOneAndUpdate.mock.calls[0] as [
      unknown,
      { $set: { stateEligibilitySources: Record<string, unknown>[] } },
    ];
    expect(update.$set.stateEligibilitySources[0]).toMatchObject({
      formId: 22,
      formDocumentId: null,
      statusAtEvaluation: null,
      result: 'EXEMPTED',
      exemptionId,
      exemptionStatusAtEvaluation: 5,
    });
  });

  it("freezes a ULB's exemption status from its row evidence on a FORM_AND_ROW entry", async () => {
    const electedBodyFormDocId = new Types.ObjectId();
    const electedBodySource = {
      formId: 23,
      formJsonId: new Types.ObjectId().toString(),
      ruleVersion: 1,
      formType: 'ELECTED_BODY',
      ownerLevel: 'STATE',
      evaluationLevel: 'FORM_AND_ROW',
      formDocumentId: electedBodyFormDocId.toString(),
      statusAtEvaluation: 7,
      result: 'PASSED',
      reasonCode: 'FORM_STATUS_ACCEPTED',
      evidence: {
        evidenceVersion: 1,
        resolvedFormStatus: 7,
        acceptedFormStatuses: [5, 7],
        sourceFormDocumentId: electedBodyFormDocId.toString(),
        evaluatedAt: new Date().toISOString(),
      },
    };
    eligibilityService.evaluateStateLevelGate.mockResolvedValue({ sources: [electedBodySource], passed: true });
    eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
      perUlbFailedCriteria: new Map(),
      perCriterion: [],
      perUlbEligible: new Map([[ulbAId.toString(), true]]),
      rowEvidenceByFormId: new Map([
        [
          23,
          new Map([
            [
              ulbAId.toString(),
              {
                bucket: 'EXEMPTED',
                rowDocumentId: null,
                rowStatusAtEvaluation: null,
                datasetVersion: 4,
                rowValue: null,
                rowAccepted: null,
                exemptionStatus: 5,
              },
            ],
          ]),
        ],
      ]),
    });

    await service.createDraft(baseInput());

    const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [
      Array<{ insertOne: { document: Record<string, unknown> } }>,
    ];
    const eligibilitySources = ops[0].insertOne.document['eligibilitySources'] as Record<string, unknown>[];
    expect(eligibilitySources[0]).toMatchObject({
      formDocumentId: electedBodyFormDocId,
      result: 'EXEMPTED',
      reasonCode: 'ROW_EXEMPTED',
      exemptionStatusAtEvaluation: 5,
    });
  });

  it('records every ULB condition on the child, each with the exemption it relied on', async () => {
    const electedBodyFormDocId = new Types.ObjectId();
    const auditedDocId = new Types.ObjectId();
    const slbDocId = new Types.ObjectId();
    // One request document per ULB holds every formId, so Elected Body and Audited share an id.
    const requestId = new Types.ObjectId();
    const electedBodySource = {
      formId: 23,
      formJsonId: new Types.ObjectId().toString(),
      ruleVersion: 1,
      formType: 'ELECTED_BODY',
      ownerLevel: 'STATE',
      evaluationLevel: 'FORM_AND_ROW',
      formDocumentId: electedBodyFormDocId.toString(),
      statusAtEvaluation: 7,
      result: 'PASSED',
      reasonCode: 'FORM_STATUS_ACCEPTED',
      evidence: {
        evidenceVersion: 1,
        resolvedFormStatus: 7,
        acceptedFormStatuses: [5, 7],
        sourceFormDocumentId: electedBodyFormDocId.toString(),
        evaluatedAt: new Date().toISOString(),
      },
    };
    const ulbCriterion = (formId: number, type: string, evidence: Record<string, unknown>) => ({
      formId,
      type,
      formJsonId: new Types.ObjectId().toString(),
      ruleVersion: 2,
      ownerLevel: 'ULB',
      evaluationLevel: 'FORM',
      acceptedFormStatuses: [5, 7, 8],
      formEvidence: new Map([[ulbAId.toString(), evidence]]),
    });
    eligibilityService.evaluateStateLevelGate.mockResolvedValue({ sources: [electedBodySource], passed: true });
    eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
      perUlbFailedCriteria: new Map(),
      perUlbEligible: new Map([[ulbAId.toString(), true]]),
      rowEvidenceByFormId: new Map([
        [
          23,
          new Map([
            [
              ulbAId.toString(),
              {
                bucket: 'EXEMPTED',
                rowDocumentId: null,
                rowStatusAtEvaluation: null,
                datasetVersion: 1,
                rowValue: 'Not Constituted',
                rowAccepted: true,
                exemptionId: requestId.toString(),
                exemptionStatus: 5,
                exemptionKind: 'DISCRETIONARY_ULB',
              },
            ],
          ]),
        ],
      ]),
      perCriterion: [
        ulbCriterion(30, 'UPLOAD_CONFIG_AUDITED', {
          bucket: 'EXEMPTED',
          formDocumentId: auditedDocId.toString(),
          statusAtEvaluation: 1,
          exemptionId: requestId.toString(),
          exemptionStatus: 5,
          exemptionKind: 'DISCRETIONARY_ULB',
        }),
        ulbCriterion(32, 'SLB', {
          bucket: 'ELIGIBLE',
          formDocumentId: slbDocId.toString(),
          statusAtEvaluation: 8,
          exemptionId: null,
          exemptionStatus: null,
          exemptionKind: null,
        }),
      ],
    });

    await service.createDraft(baseInput());

    const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [
      Array<{ insertOne: { document: Record<string, unknown> } }>,
    ];
    const child = ops[0].insertOne.document;
    const sources = child['eligibilitySources'] as Record<string, unknown>[];
    expect(sources.map((s) => s['formId'])).toEqual([23, 30, 32]);
    expect(sources[0]).toMatchObject({
      result: 'EXEMPTED',
      exemptionId: requestId,
      exemptionStatusAtEvaluation: 5,
      exemptionKind: 'DISCRETIONARY_ULB',
    });
    expect(sources[1]).toMatchObject({
      formType: 'UPLOAD_CONFIG_AUDITED',
      formDocumentId: auditedDocId,
      statusAtEvaluation: 1,
      ruleVersion: 2,
      result: 'EXEMPTED',
      exemptionId: requestId,
      exemptionStatusAtEvaluation: 5,
      exemptionKind: 'DISCRETIONARY_ULB',
      reasonCode: 'DISCRETIONARY_EXEMPTION_PENDING',
      evidence: {
        resolvedFormStatus: 1,
        acceptedFormStatuses: [5, 7, 8],
        sourceFormDocumentId: auditedDocId.toString(),
      },
    });
    expect(sources[2]).toMatchObject({
      formDocumentId: slbDocId,
      result: 'PASSED',
      exemptionId: null,
      exemptionKind: null,
      reasonCode: 'FORM_STATUS_ACCEPTED',
    });
    expect(child['appliedExemptionIds']).toEqual([requestId]);
  });

  it('recovers cleanly when a chunk insert fails mid-flight (does not leave the parent READY)', async () => {
    batchUlbModel.bulkWrite.mockRejectedValue(new Error('insert failed'));

    await expect(service.createDraft(baseInput())).rejects.toThrow('insert failed');

    expect(batchUlbModel.deleteMany).toHaveBeenCalledWith({ claimLetter: parentId }, expect.anything());
    const [lockDeleteFilter] = lockModel.deleteMany.mock.calls[0] as [
      { claimLetter: Types.ObjectId; buildRequestId: string },
    ];
    expect(lockDeleteFilter.claimLetter).toBe(parentId);
    expect(typeof lockDeleteFilter.buildRequestId).toBe('string');
    expect(batchModel.deleteOne).toHaveBeenCalledWith({ _id: parentId, assemblyStatus: 'BUILDING' }, expect.anything());
    expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  // ─── Step 4: revalidation / verification / finalize ─────────────────────────

  it('aborts the build when the eligibility gate drifts between build and revalidation', async () => {
    eligibilityService.evaluateStateLevelGate
      .mockResolvedValueOnce({ sources: [], passed: true }) // used to build
      .mockResolvedValueOnce({ sources: [{ result: 'FAILED', reasonCode: 'X' }], passed: false }); // revalidation

    await expect(service.createDraft(baseInput())).rejects.toThrow(ConflictException);
    expect(batchModel.deleteOne).toHaveBeenCalled();
    expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('aborts the build when a used allocation changes between build and revalidation', async () => {
    eligibilityService.resolveDevolutionAllocations
      .mockResolvedValueOnce(new Map([[ulbAId.toString(), allocation]])) // used to build
      .mockResolvedValueOnce(new Map([[ulbAId.toString(), { ...allocation, allocatedAmount: 50 }]])); // revalidation

    await expect(service.createDraft(baseInput())).rejects.toThrow(ConflictException);
    expect(batchModel.deleteOne).toHaveBeenCalled();
  });

  it('aborts the build when a ULB stops being eligible before its lock went in (e.g. an admin SLB return)', async () => {
    eligibilityService.resolveUlbLevelEligibility
      .mockResolvedValueOnce({ perUlbEligible: new Map(), perCriterion: [] }) // used to build
      .mockResolvedValueOnce({ perUlbEligible: new Map([[ulbAId.toString(), false]]), perCriterion: [] }); // revalidation

    await expect(service.createDraft(baseInput())).rejects.toThrow('Eligibility changed during assembly');
    expect(batchModel.deleteOne).toHaveBeenCalled();
    expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('aborts when the persisted child count does not match the requested selection (incomplete assembly)', async () => {
    batchUlbModel.find.mockReturnValue(q([])); // nothing actually persisted

    await expect(service.createDraft(baseInput())).rejects.toThrow(ConflictException);
    expect(batchModel.deleteOne).toHaveBeenCalled();
  });

  it('aborts when a selected ULB has no matching lock at verification time', async () => {
    lockModel.find.mockReturnValue(q([])); // lock missing

    await expect(service.createDraft(baseInput())).rejects.toThrow(ConflictException);
    expect(batchModel.deleteOne).toHaveBeenCalled();
  });

  it('finalizes with an expected-state filter and records create-draft history inside the same transaction', async () => {
    await service.createDraft(baseInput());

    const [filter, update, options] = batchModel.findOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
      Record<string, unknown>,
    ];
    expect(filter).toMatchObject({ _id: parentId, assemblyStatus: 'BUILDING' });
    expect(update.$set).toMatchObject({ assemblyStatus: 'READY' });
    expect(update.$set['contentHash']).toEqual(expect.any(String));
    expect(options['session']).toBe(session);

    expect(historyService.recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromStatus: null, toStatus: 2, actionSource: 'DIRECT_STATE_REVIEW' }),
      session,
    );
    expect(session.commitTransaction).toHaveBeenCalled();
  });

  it('treats a duplicate finalization (null findOneAndUpdate result) as a safe no-op, returning the current READY doc', async () => {
    batchModel.findOneAndUpdate.mockReturnValue(q(null));
    batchModel.findById.mockReturnValue(
      q({ _id: parentId, assemblyStatus: 'READY', financialSummary: zeroFinancialSummary }),
    );

    const result = await service.createDraft(baseInput());

    expect(result.claimLetterId).toBe(String(parentId));
    expect(historyService.recordTransition).not.toHaveBeenCalled();
  });

  it('throws ConflictException when finalization returns null and no READY doc can be found either', async () => {
    batchModel.findOneAndUpdate.mockReturnValue(q(null));
    batchModel.findById.mockReturnValue(q(null));

    await expect(service.createDraft(baseInput())).rejects.toThrow(ConflictException);
  });

  // ─── updateDraft ─────────────────────────────────────────────────────────────

  describe('updateDraft', () => {
    it('throws NotFoundException when no READY claim matches the id', async () => {
      batchModel.findOne.mockReturnValue(q(null));
      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException for a STATE user requesting a different state', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      const otherStateUser: AuthUser = { ...stateUser, state: new Types.ObjectId().toString() };
      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, otherStateUser),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws ConflictException when the draft is not IN_PROGRESS', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc({ currentFormStatus: 5 })));
      // The atomic edit-lock claim's filter requires currentFormStatus: IN_PROGRESS, so a real DB
      // wouldn't match this doc — simulate that by having the claim miss, then the differentiated
      // re-fetch see the same non-IN_PROGRESS state.
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(null));
      batchModel.findById.mockReturnValue(q(parentDoc({ currentFormStatus: 5 })));
      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow(ConflictException);
    });

    it('throws ConflictException on a stale revision', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc({ revision: 3 })));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(null));
      batchModel.findById.mockReturnValue(q(parentDoc({ revision: 3 })));
      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow(ConflictException);
    });

    it('throws a specific ConflictException when another update is already in flight', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(null));
      // A *fresh* (unexpired) lock — this is the "someone else is actively editing" case.
      batchModel.findById.mockReturnValue(
        q(parentDoc({ editLockToken: 'some-other-token', editLockAcquiredAt: new Date() })),
      );
      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow(/currently being edited/i);
    });

    it('treats an expired edit lock as unclaimed rather than "currently being edited"', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(null));
      // A lock acquired an hour ago is well past the 5-minute lease — the claim query itself would
      // have matched a real DB in this state, so this failure must be attributed to something else
      // (here, nothing else is wrong, so it falls through to the generic conflict message).
      batchModel.findById.mockReturnValue(
        q(parentDoc({ editLockToken: 'some-stale-token', editLockAcquiredAt: new Date(Date.now() - 60 * 60_000) })),
      );
      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.not.toThrow(/currently being edited/i);
    });

    it('claims the edit lock atomically before touching any child rows', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      // Current rows hold 95, the request 100: a real change, so the rebuild runs.
      batchUlbModel.find
        .mockReturnValueOnce(q([persistedChild({ ulbId: ulbAId, claimedAmount: 95 })]))
        .mockReturnValue(q([persistedChild({ ulbId: ulbAId })]));
      lockModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));

      await service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser);

      const [claimFilter, claimUpdate] = batchModel.findOneAndUpdate.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
      ];
      expect(claimFilter).toMatchObject({
        _id: parentId.toString(),
        assemblyStatus: 'READY',
        currentFormStatus: 2,
        revision: 0,
      });
      // Self-expiring lease, not a bare null check — a stale claim must be reclaimable inline.
      expect(claimFilter['$or']).toEqual([
        { editLockToken: null },
        { editLockAcquiredAt: { $lt: expect.any(Date) as unknown } },
      ]);
      expect(typeof claimUpdate.$set['editLockToken']).toBe('string');
    });

    it('rejects an empty selection before touching locks', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      await expect(service.updateDraft(parentId.toString(), [], 0, stateUser)).rejects.toThrow(BadRequestException);
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    it('rejects a duplicate ULB within the new selection', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      await expect(
        service.updateDraft(
          parentId.toString(),
          [
            { ulbId: ulbAId.toString(), claimedAmount: 100 },
            { ulbId: ulbAId.toString(), claimedAmount: 100 },
          ],
          0,
          stateUser,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    /** Replacing ulbA with ulbB: ulbB resolves as a known ULB with an allocation. */
    function replaceAWithB() {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      ulbModel.find.mockReturnValue(q([{ _id: ulbBId, name: 'Beta ULB', censusCode: '222', sbCode: null }]));
      eligibilityService.resolveDevolutionAllocations.mockResolvedValue(new Map([[ulbBId.toString(), allocation]]));
    }

    const editLockReleased = () =>
      expect(batchModel.updateOne).toHaveBeenCalledWith(
        { _id: parentId, editLockToken: expect.any(String) as unknown },
        { $set: { editLockToken: null, editLockAcquiredAt: null } },
      );

    it('locks added ULBs up front and releases removed ones only in the finalize transaction', async () => {
      replaceAWithB();
      batchModel.findOneAndUpdate
        .mockReturnValueOnce(q(parentDoc())) // the edit-lock claim
        .mockReturnValueOnce(q(parentDoc({ revision: 1 }))); // the finalize
      // currentChildren sees ulbA only; verify's re-fetch sees the rebuilt set, ulbB only.
      batchUlbModel.find
        .mockReturnValueOnce(q([{ ulbId: ulbAId }]))
        .mockReturnValueOnce(q([persistedChild({ ulbId: ulbBId })]));
      lockModel.find.mockReturnValue(q([{ ulbId: ulbBId }]));

      await service.updateDraft(parentId.toString(), [{ ulbId: ulbBId.toString(), claimedAmount: 100 }], 0, stateUser);

      const [insertedLocks] = lockModel.insertMany.mock.calls[0] as [Array<{ ulbId: Types.ObjectId }>];
      expect(insertedLocks.map((l) => l.ulbId.toString())).toEqual([ulbBId.toString()]);
      expect(lockModel.deleteMany).toHaveBeenCalledTimes(1);
      expect(lockModel.deleteMany).toHaveBeenCalledWith(
        { claimLetter: parentId, ulbId: { $in: [ulbAId] } },
        { session },
      );
      // Released after the draft write, in the same transaction, never before the rebuild.
      const finalizeOrder = batchModel.findOneAndUpdate.mock.invocationCallOrder[1];
      expect(lockModel.deleteMany.mock.invocationCallOrder[0]).toBeGreaterThan(finalizeOrder);
      expect(batchUlbModel.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(finalizeOrder);
      expect(session.commitTransaction).toHaveBeenCalledTimes(2); // addLocks, then finalize
    });

    it('rejects and rolls back the added locks when an added ULB is already locked elsewhere', async () => {
      replaceAWithB();
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));
      lockModel.insertMany.mockRejectedValue(duplicateKeyError());

      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbBId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow(/already locked/i);
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
      expect(lockModel.deleteMany).not.toHaveBeenCalled();
      editLockReleased();
    });

    it('names an added ULB another claim holds, by its row in the edit request', async () => {
      replaceAWithB();
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));
      lockModel.insertMany.mockRejectedValue(duplicateKeyError());
      eligibilityService.resolveClaimedUlbBatches.mockResolvedValue(
        new Map([[ulbBId.toString(), { batchNumber: null, resubmissionNumber: 0, statusLabel: null }]]),
      );

      let thrown: ConflictException | undefined;
      try {
        await service.updateDraft(parentId.toString(), [{ ulbId: ulbBId.toString() }], 0, stateUser);
      } catch (err) {
        thrown = err as ConflictException;
      }

      expect(thrown?.getResponse()).toMatchObject({
        code: 'CLAIM_LETTER_ULBS_REJECTED',
        errors: {
          'ulbSelections.0.ulbId': [
            { field: 'ulbId', code: 'IN_ANOTHER_CLAIM', message: 'Already in another claim letter.' },
          ],
        },
      });
      // This draft's own locks are not "another claim".
      expect(eligibilityService.resolveClaimedUlbBatches).toHaveBeenCalledWith(
        stateId.toString(),
        yearId.toString(),
        1,
        parentId.toString(),
      );
      editLockReleased();
    });

    it('names locked and ineligible rows of an edit in one refusal, excluding its own locks', async () => {
      replaceAWithB();
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));
      // ulbA no longer resolves (ineligible); ulbB is valid, but another claim holds it.
      eligibilityService.resolveClaimedUlbBatches.mockResolvedValue(
        new Map([
          [ulbBId.toString(), { batchNumber: 3, resubmissionNumber: 0, statusLabel: 'Returned for Correction' }],
        ]),
      );

      const thrown = await service
        .updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString() }, { ulbId: ulbBId.toString() }], 0, stateUser)
        .catch((err: unknown) => err);

      expect(thrown).toBeInstanceOf(BadRequestException);
      expect((thrown as BadRequestException).getResponse()).toMatchObject({
        errors: {
          'ulbSelections.0.ulbId': [{ code: 'INELIGIBLE' }],
          'ulbSelections.1.ulbId': [
            { code: 'IN_ANOTHER_CLAIM', message: 'Already in Claim Letter 3 (Returned for Correction).' },
          ],
        },
      });
      expect(eligibilityService.resolveClaimedUlbBatches).toHaveBeenCalledWith(
        stateId.toString(),
        yearId.toString(),
        1,
        parentId.toString(),
      );
      expect(lockModel.insertMany).not.toHaveBeenCalled();
      editLockReleased();
    });

    it('writes no lock when the new selection is rejected, and releases the edit lock', async () => {
      replaceAWithB();
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));

      // Allocation 100: 500 is not the allocation (switch off), and outside 90-110% too.
      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbBId.toString(), claimedAmount: 500 }], 0, stateUser),
      ).rejects.toThrow(BadRequestException);

      expect(lockModel.insertMany).not.toHaveBeenCalled();
      expect(lockModel.deleteMany).not.toHaveBeenCalled();
      expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
      editLockReleased();
    });

    it('after a failure past locking, deletes only the added locks and then releases the edit lock', async () => {
      replaceAWithB();
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([persistedChild({ ulbId: ulbAId })]));
      batchUlbModel.bulkWrite.mockRejectedValueOnce(new Error('insert failed')).mockResolvedValue({});

      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbBId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow('insert failed');

      // ulbA's lock was never released, so nothing is re-inserted; only ulbB's new lock goes.
      expect(lockModel.insertMany).toHaveBeenCalledTimes(1);
      expect(lockModel.deleteMany).toHaveBeenCalledTimes(1);
      expect(lockModel.deleteMany).toHaveBeenCalledWith({ claimLetter: parentId, ulbId: { $in: [ulbBId] } });
      editLockReleased();
      expect(lockModel.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        batchModel.updateOne.mock.invocationCallOrder[0],
      );
    });

    it('increments revision and updates financialSummary/contentHash on success', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate
        .mockReturnValueOnce(q(parentDoc())) // the upfront edit-lock claim
        .mockReturnValueOnce(
          q({ _id: parentId, revision: 1, currentFormStatus: 2, financialSummary: zeroFinancialSummary }),
        ); // the finalize
      // Same ULB (no lock diff), new amount: the persisted set is re-verified with the full shape.
      batchUlbModel.find
        .mockReturnValueOnce(q([persistedChild({ ulbId: ulbAId, claimedAmount: 95 })]))
        .mockReturnValue(q([persistedChild({ ulbId: ulbAId })]));
      lockModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));

      const result = await service.updateDraft(
        parentId.toString(),
        [{ ulbId: ulbAId.toString(), claimedAmount: 100 }],
        0,
        stateUser,
      );

      expect(result).toMatchObject({ claimLetterId: String(parentId), revision: 1, currentFormStatus: 2 });
      const [finalizeFilter, finalizeUpdate] = batchModel.findOneAndUpdate.mock.calls[1] as [
        Record<string, unknown>,
        { $set: Record<string, unknown>; $inc: Record<string, unknown> },
      ];
      expect(finalizeFilter).toMatchObject({ _id: parentId, currentFormStatus: 2 });
      expect(typeof finalizeFilter['editLockToken']).toBe('string');
      expect(finalizeUpdate.$set).toMatchObject({ editLockToken: null, editLockAcquiredAt: null });
      // The uploaded signed letter no longer matches the edited ULBs.
      expect(finalizeUpdate.$set).toMatchObject({ signedClaimFile: null });
      expect(finalizeUpdate.$inc).toEqual({ revision: 1 });
      expect(historyService.recordTransition).not.toHaveBeenCalled();
    });

    // ─── Data-loss/false-conflict regression coverage ───────────────────────
    // updateDraftRaw used to delete the existing children before validating the new selection,
    // so a business-rule rejection or a post-persist verification failure would permanently wipe
    // a previously valid draft with nothing to restore it. These tests cover the fix.

    it('does not delete existing children when the new selection fails validation', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([persistedChild({ ulbId: ulbAId, claimedAmount: 95 })]));
      lockModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));
      eligibilityService.resolveUlbLevelEligibility.mockResolvedValue({
        perUlbFailedCriteria: new Map(),
        perCriterion: [],
        perUlbEligible: new Map([[ulbAId.toString(), false]]),
      });

      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow(BadRequestException);

      expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
    });

    it('restores the previous children when persisting the new set fails after the old set was deleted', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      const oldChild = persistedChild({ ulbId: ulbAId });
      batchUlbModel.find.mockReturnValue(q([oldChild]));
      ulbModel.find.mockReturnValue(q([{ _id: ulbBId, name: 'Beta ULB', censusCode: '222', sbCode: null }]));
      eligibilityService.resolveDevolutionAllocations.mockResolvedValue(new Map([[ulbBId.toString(), allocation]]));
      batchUlbModel.bulkWrite.mockRejectedValueOnce(new Error('insert failed')).mockResolvedValue({});

      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbBId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow('insert failed');

      expect(batchUlbModel.deleteMany).toHaveBeenCalledWith({ claimLetter: parentId });
      expect(batchUlbModel.bulkWrite).toHaveBeenCalledTimes(2);
      const [restoreOps] = batchUlbModel.bulkWrite.mock.calls[1] as [
        Array<{ insertOne: { document: Record<string, unknown> } }>,
      ];
      expect(String(restoreOps[0].insertOne.document['ulbId'])).toBe(ulbAId.toString());
    });

    it('keeps the draft, its revision and the signed letter when nothing changed', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([persistedChild({ ulbId: ulbAId })]));
      batchModel.findById.mockReturnValue(q(parentDoc({ signedClaimFile: { path: 'claim-letter/signed.pdf' } })));

      const result = await service.updateDraft(
        parentId.toString(),
        [{ ulbId: ulbAId.toString(), claimedAmount: 100 }],
        0,
        stateUser,
      );

      expect(result).toMatchObject({ claimLetterId: String(parentId), revision: 0 });
      expect(batchModel.findOneAndUpdate).toHaveBeenCalledTimes(1); // the edit-lock claim only
      expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
      expect(batchModel.updateOne).toHaveBeenCalledWith(
        { _id: parentId, editLockToken: expect.any(String) as unknown },
        { $set: { editLockToken: null, editLockAcquiredAt: null } },
      );
    });

    it('treats the same ULBs without amounts as unchanged when each stored claim is its allocation', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([persistedChild({ ulbId: ulbAId })]));
      batchModel.findById.mockReturnValue(q(parentDoc()));

      const result = await service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString() }], 0, stateUser);

      expect(result).toMatchObject({ revision: 0 });
      expect(batchModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
    });

    it('does not treat a different sent amount as unchanged; it is rejected while the switch is off', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      batchUlbModel.find.mockReturnValue(q([persistedChild({ ulbId: ulbAId })]));
      lockModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));

      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 105 }], 0, stateUser),
      ).rejects.toThrow(BadRequestException);
      expect(batchUlbModel.deleteMany).not.toHaveBeenCalled();
    });

    it('restores the previous children when post-persist verification fails', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValueOnce(q(parentDoc()));
      const oldChild = persistedChild({ ulbId: ulbAId, claimedAmount: 95 });
      batchUlbModel.find
        .mockReturnValueOnce(q([oldChild])) // currentChildren, before the edit
        .mockReturnValueOnce(q([])); // persistedChildren re-fetch inside verify — nothing there

      await expect(
        service.updateDraft(parentId.toString(), [{ ulbId: ulbAId.toString(), claimedAmount: 100 }], 0, stateUser),
      ).rejects.toThrow(ConflictException);

      expect(batchUlbModel.deleteMany).toHaveBeenCalledTimes(2);
      expect(batchUlbModel.bulkWrite).toHaveBeenCalledTimes(2);
      const [restoreOps] = batchUlbModel.bulkWrite.mock.calls[1] as [
        Array<{ insertOne: { document: Record<string, unknown> } }>,
      ];
      expect(String(restoreOps[0].insertOne.document['ulbId'])).toBe(ulbAId.toString());
    });
  });

  // ─── abandonDraft ────────────────────────────────────────────────────────────

  describe('abandonDraft', () => {
    it('throws NotFoundException when no READY claim matches the id', async () => {
      batchModel.findOne.mockReturnValue(q(null));
      await expect(service.abandonDraft(parentId.toString(), stateUser)).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException for a STATE user requesting a different state', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      const otherStateUser: AuthUser = { ...stateUser, state: new Types.ObjectId().toString() };
      await expect(service.abandonDraft(parentId.toString(), otherStateUser)).rejects.toThrow(ForbiddenException);
    });

    it('is idempotent: returns the current doc without touching locks when already abandoned', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc({ isAbandoned: true })));

      const result = await service.abandonDraft(parentId.toString(), stateUser);

      expect(result).toMatchObject({ isAbandoned: true });
      expect(connection.startSession).not.toHaveBeenCalled();
      expect(historyService.recordTransition).not.toHaveBeenCalled();
    });

    it('throws ConflictException when the draft is not IN_PROGRESS and not already abandoned', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc({ currentFormStatus: 5 })));
      await expect(service.abandonDraft(parentId.toString(), stateUser)).rejects.toThrow(ConflictException);
    });

    it('deletes only ACTIVE locks for this claim and records history inside one transaction', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValue(
        q({
          _id: parentId,
          state: stateId,
          year: yearId,
          installment: 1,
          batchNumber: 1,
          version: 1,
          isAbandoned: true,
          financialSummary: zeroFinancialSummary,
        }),
      );

      const result = await service.abandonDraft(parentId.toString(), stateUser);

      expect(lockModel.deleteMany).toHaveBeenCalledWith(
        { claimLetter: parentId, lockState: 'ACTIVE' },
        expect.anything(),
      );
      expect(historyService.recordTransition).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'ABANDONED_BY_STATE', fromStatus: 2, toStatus: 2 }),
        session,
      );
      expect(session.commitTransaction).toHaveBeenCalled();
      expect(result).toMatchObject({ isAbandoned: true, currentFormStatusLabel: 'Discarded' });
    });

    it('treats a concurrent race (findOneAndUpdate returns null) as idempotent if the doc is already abandoned', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValue(q(null));
      batchModel.findById.mockReturnValue(q(parentDoc({ isAbandoned: true })));

      const result = await service.abandonDraft(parentId.toString(), stateUser);

      expect(result).toMatchObject({ isAbandoned: true });
      expect(lockModel.deleteMany).not.toHaveBeenCalled();
      expect(historyService.recordTransition).not.toHaveBeenCalled();
    });

    it('throws ConflictException when findOneAndUpdate returns null and the doc still is not abandoned', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValue(q(null));
      batchModel.findById.mockReturnValue(q(parentDoc({ isAbandoned: false })));

      await expect(service.abandonDraft(parentId.toString(), stateUser)).rejects.toThrow(ConflictException);
    });

    it('throws a specific ConflictException when an updateDraft call is currently mid-rebuild', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      // The atomic abandon guard now also requires the edit lock to be absent/expired — simulate a
      // real DB rejecting the match because an update currently holds a *fresh* (unexpired) lock.
      batchModel.findOneAndUpdate.mockReturnValue(q(null));
      batchModel.findById.mockReturnValue(
        q(parentDoc({ editLockToken: 'some-update-token', editLockAcquiredAt: new Date() })),
      );

      await expect(service.abandonDraft(parentId.toString(), stateUser)).rejects.toThrow(/currently being edited/i);
    });

    it('treats an expired edit lock as unclaimed and abandons successfully', async () => {
      batchModel.findOne.mockReturnValue(q(parentDoc()));
      batchModel.findOneAndUpdate.mockReturnValue(
        q({
          _id: parentId,
          state: stateId,
          year: yearId,
          installment: 1,
          batchNumber: 1,
          version: 1,
          isAbandoned: true,
          financialSummary: zeroFinancialSummary,
        }),
      );

      const result = await service.abandonDraft(parentId.toString(), stateUser);

      expect(result).toMatchObject({ isAbandoned: true });
      const [filter] = batchModel.findOneAndUpdate.mock.calls[0] as [Record<string, unknown>];
      expect(filter['$or']).toEqual([
        { editLockToken: null },
        { editLockAcquiredAt: { $lt: expect.any(Date) as unknown } },
      ]);
    });
  });

  // ─── createNewVersion (mechanism only, no caller in V1 — docs/adr/0003-workflow-transitions.md) ──

  describe('createNewVersion', () => {
    const newParentId = new Types.ObjectId();

    function previousParentDoc(overrides: Record<string, unknown> = {}) {
      return {
        _id: parentId,
        state: stateId,
        year: yearId,
        installment: 1,
        batchNumber: 1,
        version: 1,
        currentFormStatus: 6, // RETURNED_BY_MOHUA
        assemblyStatus: 'READY',
        isAbandoned: false,
        ...overrides,
      };
    }

    it('throws NotFoundException when no READY claim matches previousClaimId', async () => {
      batchModel.findOne.mockReturnValue(q(null));
      await expect(service.createNewVersion(parentId.toString(), 'reason', stateUser)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ForbiddenException for a STATE user requesting a different state', async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc()));
      const otherStateUser: AuthUser = { ...stateUser, state: new Types.ObjectId().toString() };
      await expect(service.createNewVersion(parentId.toString(), 'reason', otherStateUser)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws ConflictException when the previous claim is abandoned', async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc({ isAbandoned: true })));
      await expect(service.createNewVersion(parentId.toString(), 'reason', stateUser)).rejects.toThrow(
        ConflictException,
      );
    });

    it('throws ConflictException when the previous claim has reached a terminal status', async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc({ currentFormStatus: 7 })));
      await expect(service.createNewVersion(parentId.toString(), 'reason', stateUser)).rejects.toThrow(
        ConflictException,
      );
    });

    it('throws ConflictException when the previous claim has no children to carry forward', async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc()));
      batchUlbModel.find.mockReturnValueOnce(q([]));
      await expect(service.createNewVersion(parentId.toString(), 'reason', stateUser)).rejects.toThrow(
        ConflictException,
      );
    });

    it('creates a fresh version carrying forward the previous ULB selections, links supersession, and records history', async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc()));
      batchModel.create.mockResolvedValue([{ _id: newParentId, batchNumber: 1, version: 2 }]);
      batchUlbModel.find
        .mockReturnValueOnce(q([{ ulbId: ulbAId, claimedAmount: 100 }])) // previousChildren
        .mockReturnValueOnce(q([persistedChild({ claimLetter: newParentId, version: 2 })])); // new persisted children
      lockModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));
      batchModel.findOneAndUpdate.mockReturnValue(
        q({ _id: newParentId, assemblyStatus: 'READY', batchNumber: 1, version: 2, supersedes: parentId }),
      );

      const result = await service.createNewVersion(parentId.toString(), 'MoHUA rejected the claim', stateUser);

      expect(result).toMatchObject({ _id: newParentId, version: 2 });

      const [createArgs] = batchModel.create.mock.calls[0] as [Array<Record<string, unknown>>];
      expect(createArgs[0]).toMatchObject({ batchNumber: 1, version: 2, supersedes: parentId });
      // A new version is the same letter: no recount, same Ref No.
      expect(batchModel.countDocuments).not.toHaveBeenCalled();
      expect(createArgs[0]).toMatchObject({ resubmissionNumber: 0, fileBaseName: 'CF_KA_2026-27_1-1' });

      expect(batchModel.updateOne).toHaveBeenCalledWith(
        { _id: parentId },
        { $set: { supersededBy: newParentId } },
        expect.anything(),
      );
      expect(historyService.recordTransition).toHaveBeenCalledWith(
        expect.objectContaining({ fromStatus: null, toStatus: 2, reason: 'MoHUA rejected the claim' }),
        session,
      );
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it("keeps a resubmitted letter's -R number on its new version", async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc({ resubmissionNumber: 1 })));
      batchModel.create.mockResolvedValue([{ _id: newParentId, batchNumber: 1, version: 2 }]);
      batchUlbModel.find
        .mockReturnValueOnce(q([{ ulbId: ulbAId, claimedAmount: 100 }]))
        .mockReturnValueOnce(q([persistedChild({ claimLetter: newParentId, version: 2 })]));
      lockModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));
      batchModel.findOneAndUpdate.mockReturnValue(
        q({ _id: newParentId, assemblyStatus: 'READY', batchNumber: 1, version: 2, supersedes: parentId }),
      );

      await service.createNewVersion(parentId.toString(), 'reason', stateUser);

      const [createArgs] = batchModel.create.mock.calls[0] as [Array<Record<string, unknown>>];
      expect(createArgs[0]).toMatchObject({ resubmissionNumber: 1, fileBaseName: 'CF_KA_2026-27_1-1-R1' });
    });

    it.each([
      ['off: takes the current allocation, not the old claim', false, 100],
      ['on: carries the old claim forward', true, 95],
    ])('with the claim-amount switch %s', async (_label, editable, expectedClaim) => {
      formJsonConfigService.loadClaimAmountConfig.mockResolvedValue({ editable, lowerPercent: 90, upperPercent: 110 });
      batchModel.findOne.mockReturnValue(q(previousParentDoc()));
      batchModel.create.mockResolvedValue([{ _id: newParentId, batchNumber: 1, version: 2 }]);
      // The previous version claimed 95; the allocation is now 100.
      batchUlbModel.find
        .mockReturnValueOnce(q([{ ulbId: ulbAId, claimedAmount: 95 }]))
        .mockReturnValueOnce(
          q([persistedChild({ claimLetter: newParentId, version: 2, claimedAmount: expectedClaim })]),
        );
      lockModel.find.mockReturnValue(q([{ ulbId: ulbAId }]));
      batchModel.findOneAndUpdate.mockReturnValue(
        q({ _id: newParentId, assemblyStatus: 'READY', batchNumber: 1, version: 2, supersedes: parentId }),
      );

      await service.createNewVersion(parentId.toString(), 'reason', stateUser);

      const [ops] = batchUlbModel.bulkWrite.mock.calls[0] as [{ insertOne: { document: Record<string, unknown> } }[]];
      expect(ops[0].insertOne.document['claimedAmount']).toBe(expectedClaim);
    });

    it('surfaces a clear conflict when the {batchNumber,version} slot was already regenerated by a concurrent request', async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc()));
      batchUlbModel.find.mockReturnValueOnce(q([{ ulbId: ulbAId, claimedAmount: 100 }]));
      batchModel.create.mockRejectedValue(duplicateKeyError());

      await expect(service.createNewVersion(parentId.toString(), 'reason', stateUser)).rejects.toThrow(
        /already regenerated/i,
      );
      expect(session.abortTransaction).toHaveBeenCalled();
    });

    it('surfaces a clear conflict when a carried-forward ULB is already locked elsewhere', async () => {
      batchModel.findOne.mockReturnValue(q(previousParentDoc()));
      batchUlbModel.find.mockReturnValueOnce(q([{ ulbId: ulbAId, claimedAmount: 100 }]));
      lockModel.insertMany.mockRejectedValue(duplicateKeyError());

      await expect(service.createNewVersion(parentId.toString(), 'reason', stateUser)).rejects.toThrow(
        /already locked/i,
      );
      expect(session.abortTransaction).toHaveBeenCalled();
    });
  });

  // ─── acknowledgeLocks (mechanism only, no caller in V1 — docs/adr/0003-workflow-transitions.md) ──

  describe('acknowledgeLocks', () => {
    it('converts only ACTIVE locks for this claim to ACKNOWLEDGED, scoped by claimLetter', async () => {
      await service.acknowledgeLocks(parentId.toString());

      expect(lockModel.updateMany).toHaveBeenCalledWith(
        { claimLetter: parentId, lockState: 'ACTIVE' },
        { $set: { lockState: 'ACKNOWLEDGED' } },
        { session: undefined },
      );
    });

    it('accepts an ObjectId directly and passes the session through when provided', async () => {
      const providedSession = {} as never;
      await service.acknowledgeLocks(parentId, providedSession);

      expect(lockModel.updateMany).toHaveBeenCalledWith(
        { claimLetter: parentId, lockState: 'ACTIVE' },
        { $set: { lockState: 'ACKNOWLEDGED' } },
        { session: providedSession },
      );
    });
  });

  // ─── Structural guard: never read the display-only eligibility cache ────────

  it('never calls the cached *ForDisplay eligibility variants — this pipeline authorizes builds and must always read live data', () => {
    // buildChildren()'s eligibility check and assertNoDrift()'s re-check exist specifically to
    // catch eligibility changing during/around the chunked, non-transactional child-insertion
    // window (docs/adr/0002-batching-and-locks.md) — reading from ClaimLetterEligibilityService's cached
    // evaluateStateLevelGateForDisplay/resolveUlbLevelEligibilityForDisplay here would let a state
    // build a claim against stale eligibility and would silently defeat assertNoDrift's entire
    // purpose (see claim-letter-eligibility.service.ts's doc comments on those two methods).
    const serviceSource = ClaimLetterAssemblyService.toString();
    expect(serviceSource).not.toMatch(/ForDisplay/);
  });
});
