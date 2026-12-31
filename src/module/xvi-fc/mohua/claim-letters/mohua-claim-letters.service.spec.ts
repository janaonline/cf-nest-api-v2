import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import {
  MOHUA_CLAIM_LETTERS_LISTED_STATUSES,
  MOHUA_CLAIM_LETTER_STATE_FORM_RETURNED_MESSAGE,
} from './mohua-claim-letters.constants';
import { MohuaClaimLettersService } from './mohua-claim-letters.service';

/** Mongoose chain: every builder returns the chain, `.exec()` resolves `result`. */
function q<T>(result: T) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'sort', 'skip', 'limit', 'lean', 'session']) chain[m] = jest.fn().mockReturnValue(chain);
  chain['exec'] = jest.fn().mockResolvedValue(result);
  return chain;
}

/** `Model.exists`: awaited as is, or `.session(s)` first inside a transaction. */
function existsQ<T>(result: T) {
  const query = Promise.resolve(result) as Promise<T> & { session: jest.Mock };
  query.session = jest.fn().mockReturnValue(query);
  return query;
}

const yearId = new Types.ObjectId().toString();
const tripura = { _id: new Types.ObjectId(), name: 'Tripura', code: 'TR' };
const kerala = { _id: new Types.ObjectId(), name: 'Kerala', code: 'KL' };
const batchId = new Types.ObjectId();

type BulkResult = { matchedCount: number; modifiedCount: number };

/** A mongoose write mock's call, `(filter, update)`, as the service makes it. */
type WriteCall = [Record<string, unknown>, { $set: Record<string, unknown>; $inc?: Record<string, unknown> }];

describe('MohuaClaimLettersService', () => {
  let stateModel: { find: jest.Mock; findById: jest.Mock };
  let yearModel: { findById: jest.Mock };
  let batchModel: {
    find: jest.Mock;
    findOne: jest.Mock;
    findById: jest.Mock;
    findOneAndUpdate: jest.Mock<unknown, WriteCall>;
    aggregate: jest.Mock;
    updateMany: jest.Mock<Promise<{ modifiedCount: number }>, WriteCall>;
    exists: jest.Mock;
    updateOne: jest.Mock<unknown, WriteCall>;
  };
  let batchUlbModel: {
    find: jest.Mock;
    findOne: jest.Mock;
    aggregate: jest.Mock;
    countDocuments: jest.Mock<Promise<number>, [Record<string, unknown>]>;
    exists: jest.Mock;
    updateOne: jest.Mock<unknown, WriteCall>;
    bulkWrite: jest.Mock<Promise<BulkResult>, [unknown[], { session?: unknown }?]>;
  };
  let exemptionModel: { find: jest.Mock };
  let exemptionRequests: { resolve: jest.Mock };
  let autoExemptions: { resolve: jest.Mock };
  let exemptionService: { approve: jest.Mock; reject: jest.Mock };
  let omUlbModel: { countDocuments: jest.Mock; insertMany: jest.Mock; find: jest.Mock };
  let omModel: { findOne: jest.Mock; find: jest.Mock };
  let expiryService: { describe: jest.Mock };
  let grantAllocationModel: { find: jest.Mock };
  let lockModel: { deleteMany: jest.Mock };
  let fileTokens: { signFileUrlForSession: jest.Mock };
  let eligibility: {
    getClaimStatusBreakdown: jest.Mock;
    resolveRemainingUlbIds: jest.Mock;
    recheckClaimLetter: jest.Mock;
  };
  let expectedUlbs: { resolve: jest.Mock; idsByState: jest.Mock };
  let formStatus: {
    moveFormsToMohuaReview: jest.Mock;
    returnFormsForCorrection: jest.Mock;
    describeReturnableStateForms: jest.Mock;
  };
  let undoEligibility: { touchClaimUndoGuard: jest.Mock };
  let returnNotifications: { notifyClaimLetterReturned: jest.Mock };
  let ulbEligibility: { clearCache: jest.Mock };
  let history: { recordTransition: jest.Mock; recordTransitions: jest.Mock; findLatestRejection: jest.Mock };
  let session: {
    startTransaction: jest.Mock;
    commitTransaction: jest.Mock;
    inTransaction: jest.Mock;
    abortTransaction: jest.Mock;
    endSession: jest.Mock;
  };
  let connection: { startSession: jest.Mock };
  let service: MohuaClaimLettersService;

  const batch = (extra: Record<string, unknown> = {}) => ({
    _id: batchId,
    state: tripura._id,
    year: new Types.ObjectId(yearId),
    installment: 1,
    fileBaseName: 'CF_TR_2026-27_1',
    batchNumber: 1,
    version: 1,
    revision: 3,
    submittedAt: new Date('2026-10-26T07:03:52.868Z'),
    ulbCount: 4,
    currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
    financialSummary: { currentSelectedClaim: 130_000_000 },
    signedClaimFile: { originalName: 'Doc1.pdf', path: 'a/b/Doc1.pdf', sizeKb: 67 },
    ...extra,
  });

  beforeEach(() => {
    stateModel = {
      find: jest.fn().mockReturnValue(q([kerala, tripura])),
      findById: jest.fn().mockReturnValue(q({ name: 'Tripura' })),
    };
    yearModel = { findById: jest.fn().mockReturnValue(q({ year: '2026-27' })) };
    batchModel = {
      find: jest.fn().mockReturnValue(q([])),
      findOne: jest.fn().mockReturnValue(q(batch())),
      // The letter's State sources: none relied on the State's own exemption unless a test says so.
      findById: jest.fn().mockReturnValue(q(null)),
      findOneAndUpdate: jest.fn<unknown, WriteCall>().mockReturnValue(q({ _id: batchId })),
      aggregate: jest.fn().mockReturnValue(q([])),
      updateMany: jest.fn<Promise<{ modifiedCount: number }>, WriteCall>().mockResolvedValue({ modifiedCount: 0 }),
      exists: jest.fn(() => existsQ(null)),
      // The SO mark's pin on the letter (still under SO review).
      updateOne: jest.fn<unknown, WriteCall>().mockReturnValue(q({ matchedCount: 1 })),
    };
    batchUlbModel = {
      find: jest.fn().mockReturnValue(q([])),
      aggregate: jest.fn().mockReturnValue(q([])),
      countDocuments: jest.fn<Promise<number>, [Record<string, unknown>]>().mockResolvedValue(0),
      exists: jest.fn(() => existsQ(null)),
      updateOne: jest.fn<unknown, WriteCall>().mockReturnValue(q({ matchedCount: 1 })),
      findOne: jest.fn().mockReturnValue(q({ ulbId: new Types.ObjectId(), eligibilitySources: [] })),
      // Every guarded write matches unless a test says another reviewer got there first.
      bulkWrite: jest.fn<Promise<BulkResult>, [unknown[], { session?: unknown }?]>((ops) =>
        Promise.resolve({ matchedCount: ops.length, modifiedCount: ops.length }),
      ),
    };
    grantAllocationModel = { find: jest.fn().mockReturnValue(q([])) };
    lockModel = { deleteMany: jest.fn().mockResolvedValue({ deletedCount: 4 }) };
    fileTokens = { signFileUrlForSession: jest.fn().mockReturnValue('https://signed/file') };

    eligibility = {
      // The letter still meets its conditions unless a test says otherwise (SO approve re-checks them).
      recheckClaimLetter: jest.fn().mockResolvedValue({ failedStateConditions: [], ineligibleUlbs: [] }),
      getClaimStatusBreakdown: jest.fn().mockResolvedValue({
        totalAlreadyAcknowledged: 0,
        totalClaimInProgress: 0,
        totalClaimInDraft: 0,
        availableToClaim: 0,
      }),
      resolveRemainingUlbIds: jest.fn().mockResolvedValue([]),
    };
    expectedUlbs = { resolve: jest.fn().mockResolvedValue([]), idsByState: jest.fn().mockResolvedValue(new Map()) };
    formStatus = {
      moveFormsToMohuaReview: jest.fn().mockResolvedValue({ moved: {} }),
      returnFormsForCorrection: jest.fn().mockResolvedValue([]),
      describeReturnableStateForms: jest.fn().mockResolvedValue([
        { formId: 22, returnable: true, lockReason: null, acceptedWithLetter: null },
        { formId: 35, returnable: true, lockReason: null, acceptedWithLetter: null },
      ]),
    };
    undoEligibility = { touchClaimUndoGuard: jest.fn().mockResolvedValue(undefined) };
    history = {
      recordTransition: jest.fn().mockResolvedValue(undefined),
      recordTransitions: jest.fn().mockResolvedValue(undefined),
      findLatestRejection: jest.fn().mockResolvedValue(null),
    };
    session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      inTransaction: jest.fn().mockReturnValue(true),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    connection = { startSession: jest.fn().mockResolvedValue(session) };
    exemptionModel = { find: jest.fn().mockReturnValue(q([])) };
    exemptionRequests = { resolve: jest.fn().mockResolvedValue(new Map()) };
    autoExemptions = { resolve: jest.fn().mockResolvedValue(new Map()) };
    exemptionService = {
      approve: jest.fn().mockResolvedValue(undefined),
      reject: jest.fn().mockResolvedValue(undefined),
    };
    omUlbModel = {
      countDocuments: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(0) }),
      insertMany: jest.fn().mockResolvedValue([]),
      find: jest.fn().mockReturnValue(q([])),
    };

    returnNotifications = { notifyClaimLetterReturned: jest.fn().mockResolvedValue(undefined) };
    ulbEligibility = { clearCache: jest.fn() };
    // No signed OMs unless a test says so.
    omModel = { findOne: jest.fn().mockReturnValue(q(null)), find: jest.fn().mockReturnValue(q([])) };
    expiryService = {
      describe: jest.fn().mockResolvedValue({
        expiry: { today: '2026-12-22', cutoff: '2026-12-29', flaggedCount: 0, flaggedUlbIds: [] },
        byUlb: new Map(),
      }),
    };
    service = new MohuaClaimLettersService(
      stateModel as never,
      yearModel as never,
      batchModel as never,
      batchUlbModel as never,
      grantAllocationModel as never,
      lockModel as never,
      fileTokens as never,
      eligibility as never,
      expectedUlbs as never,
      formStatus as never,
      history as never,
      connection as never,
      exemptionModel as never,
      exemptionService as never,
      omUlbModel as never,
      returnNotifications as never,
      undoEligibility as never,
      ulbEligibility as never,
      omModel as never,
      exemptionRequests as never,
      autoExemptions as never,
      expiryService as never,
    );
  });

  describe('listStates', () => {
    it('lists submitted letters under review, returned or acknowledged — never drafts, abandoned or superseded ones', async () => {
      await service.listStates(yearId, 1);

      expect(MOHUA_CLAIM_LETTERS_LISTED_STATUSES).toEqual([
        FORM_STATUS.UNDER_REVIEW_BY_SO,
        FORM_STATUS.RETURNED_BY_SO,
        FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
        FORM_STATUS.RETURNED_BY_MOHUA,
        FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
      ]);
      expect(batchModel.find).toHaveBeenCalledWith(
        expect.objectContaining({
          assemblyStatus: 'READY',
          // A returned letter is flagged abandoned to free its slot but is still listed.
          $or: [
            { isAbandoned: false },
            { currentFormStatus: { $in: [FORM_STATUS.RETURNED_BY_SO, FORM_STATUS.RETURNED_BY_MOHUA] } },
          ],
          supersededBy: null,
          currentFormStatus: { $in: MOHUA_CLAIM_LETTERS_LISTED_STATUSES },
          installment: 1,
        }),
      );
    });

    it('marks a state Received with its claimed total and ULBs, and every other state Pending', async () => {
      // In the order the database returns them for { submittedAt: -1, _id: -1 }: the newer batch 2 first.
      batchModel.find.mockReturnValue(
        q([
          batch({
            _id: new Types.ObjectId(),
            batchNumber: 2,
            ulbCount: 6,
            financialSummary: { currentSelectedClaim: 50_000_000 },
          }),
          batch(),
        ]),
      );

      const { states, year } = await service.listStates(yearId, 1);

      expect(year).toEqual({ id: yearId, label: '2026-27' });
      expect(states.map((s) => s.name)).toEqual(['Tripura', 'Kerala']);
      expect(states[1]).toMatchObject({
        firstClaimStatus: 'PENDING',
        amountClaimed: null,
        ulbsIncluded: null,
        claimLetterCount: 0,
        latestClaimNumber: null,
      });
      expect(states[0]).toMatchObject({
        firstClaimStatus: 'RECEIVED',
        amountClaimed: 180_000_000,
        ulbsIncluded: 10,
        claimLetterCount: 2,
        latestClaimNumber: 2,
      });
      // Each state carries its own letters, newest first (the expanded row and the stage chips read them); none for Kerala.
      expect(states[0].claimLetters.map((l) => l.batchNumber)).toEqual([2, 1]);
      expect(states[0].claimLetters[0]).toMatchObject({ ulbCount: 6, amount: 50_000_000 });
      const query = batchModel.find.mock.results[0].value as { sort: jest.Mock };
      expect(query.sort).toHaveBeenCalledWith({ submittedAt: -1, _id: -1 });
      expect(states[1].claimLetters).toEqual([]);
    });

    it('gives each state its total expected ULBs from one grouped query, 0 when it has none', async () => {
      expectedUlbs.idsByState.mockResolvedValue(new Map([[String(tripura._id), ['u1', 'u2', 'u3']]]));

      const { states } = await service.listStates(yearId, 1);

      expect(expectedUlbs.idsByState).toHaveBeenCalledWith(yearId);
      expect(expectedUlbs.resolve).not.toHaveBeenCalled();
      expect(states.find((s) => s.name === 'Tripura')?.totalUlbs).toBe(3);
      expect(states.find((s) => s.name === 'Kerala')?.totalUlbs).toBe(0);
    });

    it('puts states with a claim letter first, and keeps each group alphabetical', async () => {
      const assam = { _id: new Types.ObjectId(), name: 'Assam', code: 'AS' };
      stateModel.find.mockReturnValue(q([assam, kerala, tripura]));
      batchModel.find.mockReturnValue(q([batch({ state: kerala._id })]));

      const { states } = await service.listStates(yearId, 1);

      expect(states.map((s) => s.name)).toEqual(['Kerala', 'Assam', 'Tripura']);
    });

    it("shows half of the year's basic + performance grant as each state's installment allocation, null when it has none", async () => {
      grantAllocationModel.find.mockReturnValue(
        q([{ stateId: tripura._id, basic: 1_000_000_000, performance: 301_000_001 }]),
      );

      const { states } = await service.listStates(yearId, 1);

      expect(grantAllocationModel.find).toHaveBeenCalledWith({ yearId: new Types.ObjectId(yearId) });
      expect(states.find((s) => s.name === 'Tripura')?.installmentAllocation).toBe(650_500_001); // (1,000,000,000 + 301,000,001) / 2, rounded
      expect(states.find((s) => s.name === 'Kerala')?.installmentAllocation).toBeNull();
    });

    it('adds the national overview: total allocation, and claims submitted / under review / approved / returned', async () => {
      grantAllocationModel.find.mockReturnValue(
        q([
          { stateId: tripura._id, basic: 1_000_000_000, performance: 200_000_000 }, // 600,000,000 per installment
          { stateId: kerala._id, basic: 400_000_000, performance: 0 }, // 200,000,000
        ]),
      );
      const claim = (state: Types.ObjectId, currentFormStatus: number, amount: number) =>
        batch({
          _id: new Types.ObjectId(),
          state,
          currentFormStatus,
          financialSummary: { currentSelectedClaim: amount },
        });
      batchModel.find.mockReturnValue(
        q([
          claim(tripura._id, FORM_STATUS.UNDER_REVIEW_BY_SO, 100_000_000),
          claim(tripura._id, FORM_STATUS.UNDER_REVIEW_BY_MOHUA, 130_000_000),
          claim(tripura._id, FORM_STATUS.RETURNED_BY_SO, 60_000_000),
          claim(kerala._id, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA, 50_000_000),
        ]),
      );

      const { overview } = await service.listStates(yearId, 1);

      expect(overview).toEqual({
        totalAllocation: 800_000_000,
        stateCount: 2,
        // All four letters count as claims; the returned one's amount is left out (its ULBs are resubmitted).
        submitted: { claims: 4, states: 2, amount: 280_000_000 },
        underReview: { claims: 1, states: 1, amount: 100_000_000 },
        // Verified by the SO (5) counts as approved, with acknowledged (7).
        approved: { claims: 2, states: 2, amount: 180_000_000 },
        returned: { claims: 1, states: 1, amount: 60_000_000 },
        // No signed OM yet.
        recommendedToDoe: { oms: 0, states: 0, ulbs: 0, amount: 0 },
      });
    });

    describe('Recommended to DoE', () => {
      const letterId = new Types.ObjectId();
      const signedOm = (claimLetter: Types.ObjectId, state: Types.ObjectId, ulbCount: number, totalAmount: number) => ({
        _id: new Types.ObjectId(),
        claimLetter,
        state,
        ulbCount,
        totalAmount,
      });

      it('reads only OMs whose signed copy is uploaded, for the year and installment', async () => {
        await service.listStates(yearId, 1);

        // A generated OM (status GENERATED) is never read, so it never counts.
        expect(omModel.find).toHaveBeenCalledWith({
          year: new Types.ObjectId(yearId),
          installment: 1,
          status: 'SIGNED_UPLOADED',
        });
        const query = omModel.find.mock.results[0].value as { select: jest.Mock };
        expect(query.select).toHaveBeenCalledWith('state claimLetter ulbCount totalAmount');
      });

      it("adds up each signed OM's own amount and ULBs, and counts the States", async () => {
        const keralaLetter = new Types.ObjectId();
        batchModel.find.mockReturnValue(
          q([batch({ _id: letterId }), batch({ _id: keralaLetter, state: kerala._id, batchNumber: 1 })]),
        );
        omModel.find.mockReturnValue(
          q([signedOm(letterId, tripura._id, 34, 10_056_000_000), signedOm(keralaLetter, kerala._id, 5, 44_000_000)]),
        );

        const { overview } = await service.listStates(yearId, 1);

        expect(overview.recommendedToDoe).toEqual({ oms: 2, states: 2, ulbs: 39, amount: 10_100_000_000 });
      });

      it('skips an OM whose letter is not listed, or whose State the overview leaves out', async () => {
        const andaman = { _id: new Types.ObjectId() };
        const andamanLetter = new Types.ObjectId();
        // The Andaman letter is loaded, but its State is not in the list (a UT / excluded code).
        batchModel.find.mockReturnValue(
          q([batch({ _id: letterId }), batch({ _id: andamanLetter, state: andaman._id })]),
        );
        omModel.find.mockReturnValue(
          q([
            signedOm(letterId, tripura._id, 34, 10_056_000_000),
            signedOm(andamanLetter, andaman._id, 3, 9_000_000),
            signedOm(new Types.ObjectId(), tripura._id, 2, 1_000_000), // its letter is not listed
          ]),
        );

        const { overview } = await service.listStates(yearId, 1);

        expect(overview.recommendedToDoe).toEqual({ oms: 1, states: 1, ulbs: 34, amount: 10_056_000_000 });
      });

      it('keeps the letter in Approved once its signed OM is uploaded', async () => {
        batchModel.find.mockReturnValue(
          q([batch({ _id: letterId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, ulbCount: 34 })]),
        );
        omModel.find.mockReturnValue(q([signedOm(letterId, tripura._id, 34, 130_000_000)]));

        const { overview } = await service.listStates(yearId, 1);

        expect(overview.approved).toEqual({ claims: 1, states: 1, amount: 130_000_000 });
        expect(overview.recommendedToDoe).toEqual({ oms: 1, states: 1, ulbs: 34, amount: 130_000_000 });
      });

      it('gives the State page its own signed OMs, and the overview equals the sum of the State pages', async () => {
        const tripura2 = new Types.ObjectId();
        const keralaLetter = new Types.ObjectId();
        const batches = [
          batch({ _id: letterId }),
          batch({ _id: tripura2, batchNumber: 2 }),
          batch({ _id: keralaLetter, state: kerala._id }),
        ];
        const oms = [
          signedOm(letterId, tripura._id, 34, 10_056_000_000),
          signedOm(tripura2, tripura._id, 6, 20_000_000),
          signedOm(keralaLetter, kerala._id, 5, 44_000_000),
        ];
        // Each model honours the State filter, as the database would.
        const ofState = <T extends { state: Types.ObjectId }>(rows: T[], filter: { state?: Types.ObjectId }) =>
          rows.filter((row) => !filter.state || String(row.state) === String(filter.state));
        batchModel.find.mockImplementation((filter: { state?: Types.ObjectId }) => q(ofState(batches, filter)));
        omModel.find.mockImplementation((filter: { state?: Types.ObjectId }) => q(ofState(oms, filter)));

        const { overview } = await service.listStates(yearId, 1);
        const tripuraPage = await service.listStateClaimLetters(String(tripura._id), yearId, 1);
        const keralaPage = await service.listStateClaimLetters(String(kerala._id), yearId, 1);

        expect(omModel.find).toHaveBeenCalledWith({
          year: new Types.ObjectId(yearId),
          installment: 1,
          status: 'SIGNED_UPLOADED',
          state: tripura._id,
        });
        expect(tripuraPage.recommendedToDoe).toEqual({ oms: 2, states: 1, ulbs: 40, amount: 10_076_000_000 });
        expect(keralaPage.recommendedToDoe).toEqual({ oms: 1, states: 1, ulbs: 5, amount: 44_000_000 });
        expect(overview.recommendedToDoe.amount).toBe(
          tripuraPage.recommendedToDoe.amount + keralaPage.recommendedToDoe.amount,
        );
        expect(overview.recommendedToDoe.ulbs).toBe(
          tripuraPage.recommendedToDoe.ulbs + keralaPage.recommendedToDoe.ulbs,
        );
      });

      it('shows 0 on a State page with no signed OM', async () => {
        batchModel.find.mockReturnValue(q([batch()]));

        const { recommendedToDoe } = await service.listStateClaimLetters(String(tripura._id), yearId, 1);

        expect(recommendedToDoe).toEqual({ oms: 0, states: 0, ulbs: 0, amount: 0 });
      });
    });

    it('404s for an unknown year and for an installment that is not supported yet', async () => {
      yearModel.findById.mockReturnValue(q(null));
      await expect(service.listStates(yearId, 1)).rejects.toThrow(NotFoundException);
      await expect(service.listStates(yearId, 2)).rejects.toThrow(NotFoundException);
    });
  });

  describe('listStateClaimLetters', () => {
    it("returns the state's letters with number, received date, ULBs, amount and status", async () => {
      batchModel.find.mockReturnValue(q([batch()]));

      const result = await service.listStateClaimLetters(String(tripura._id), yearId, 1);

      expect(result.state).toEqual({ id: String(tripura._id), name: 'Tripura' });
      expect(result.claimLetters).toEqual([
        {
          id: String(batchId),
          number: 'CF_TR_2026-27_1',
          batchNumber: 1,
          receivedOn: '2026-10-26T07:03:52.868Z',
          ulbCount: 4,
          amount: 130_000_000,
          status: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
          statusLabel: 'Under Review by MoHUA',
          returnedWith: null,
        },
      ]);
    });

    it('names the letter a letter was returned with, and the State forms (ADR 0009)', async () => {
      const otherId = new Types.ObjectId();
      batchModel.find.mockReturnValue(
        q([
          batch({
            currentFormStatus: FORM_STATUS.RETURNED_BY_SO,
            returnedWith: {
              claimLetter: otherId,
              letterName: 'Claim Letter 1',
              letterRef: 'CF_TR_2026-27_1-1',
              formIds: [22],
              formNames: ['SFC Status'],
            },
          }),
        ]),
      );

      const result = await service.listStateClaimLetters(String(tripura._id), yearId, 1);

      expect(result.claimLetters[0].returnedWith).toEqual({
        letterId: String(otherId),
        number: 'CF_TR_2026-27_1-1',
        formNames: ['SFC Status'],
      });
    });

    it('summarises the state: ULBs claimed and pending, ULBs per status, and the amount claimed against the balance', async () => {
      const allocation = 1_000_000_000; // (basic 1.2bn + performance 0.8bn) / 2
      grantAllocationModel.find.mockReturnValue(
        q([{ stateId: tripura._id, basic: 1_200_000_000, performance: 800_000_000 }]),
      );
      batchModel.find.mockReturnValue(
        q([
          batch({ ulbCount: 40, currentFormStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA }),
          batch({ _id: new Types.ObjectId(), ulbCount: 12, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }),
          batch({ _id: new Types.ObjectId(), ulbCount: 10, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO }),
          batch({ _id: new Types.ObjectId(), ulbCount: 6, currentFormStatus: FORM_STATUS.RETURNED_BY_MOHUA }),
          batch({ _id: new Types.ObjectId(), ulbCount: 4, currentFormStatus: FORM_STATUS.RETURNED_BY_SO }),
        ]),
      );
      expectedUlbs.resolve.mockResolvedValue(Array.from({ length: 123 }, (_, i) => ({ ulbId: `u${i}` })));
      eligibility.resolveRemainingUlbIds.mockResolvedValue(Array.from({ length: 51 }, (_, i) => `u${i}`));
      eligibility.getClaimStatusBreakdown.mockResolvedValue({
        totalAlreadyAcknowledged: 400_000_000,
        totalClaimInProgress: 200_000_000,
        totalClaimInDraft: 0,
        availableToClaim: 400_000_000,
      });

      const { summary } = await service.listStateClaimLetters(String(tripura._id), yearId, 1);

      expect(eligibility.getClaimStatusBreakdown).toHaveBeenCalledWith(String(tripura._id), yearId, 1, allocation);
      expect(summary).toEqual({
        claimedUlbs: 72,
        pendingUlbs: 51,
        // Verified by the SO (5, 12 ULBs) counts as approved with acknowledged (7, 40); only SO review (15) is pending.
        approvedUlbs: 52,
        underReviewUlbs: 10,
        returnedUlbs: 10,
        amountClaimed: 600_000_000,
        balance: 400_000_000,
      });
    });

    it('never shows a negative balance when a state has claimed more than its allocation', async () => {
      grantAllocationModel.find.mockReturnValue(q([{ stateId: tripura._id, basic: 100, performance: 100 }]));
      batchModel.find.mockReturnValue(q([batch()]));
      eligibility.getClaimStatusBreakdown.mockResolvedValue({
        totalAlreadyAcknowledged: 0,
        totalClaimInProgress: 500,
        totalClaimInDraft: 0,
        availableToClaim: -400,
      });

      const { summary } = await service.listStateClaimLetters(String(tripura._id), yearId, 1);

      expect(summary.balance).toBe(0);
    });

    it("leaves a returned letter's amount and ULBs out of the states table (its ULBs go into the next letter)", async () => {
      batchModel.find.mockReturnValue(
        q([
          batch({ currentFormStatus: FORM_STATUS.RETURNED_BY_MOHUA }),
          batch({ _id: new Types.ObjectId(), ulbCount: 6, financialSummary: { currentSelectedClaim: 50_000_000 } }),
        ]),
      );

      const { states } = await service.listStates(yearId, 1);

      expect(states[0]).toMatchObject({ amountClaimed: 50_000_000, ulbsIncluded: 6 });
    });

    it('404s for an unknown state', async () => {
      stateModel.findById.mockReturnValue(q(null));
      await expect(service.listStateClaimLetters(String(tripura._id), yearId, 1)).rejects.toThrow(NotFoundException);
    });

    it('lists the latest submitted letter first', async () => {
      await service.listStateClaimLetters(String(tripura._id), yearId, 1);

      const query = batchModel.find.mock.results[0].value as { sort: jest.Mock };
      expect(query.sort).toHaveBeenCalledWith({ submittedAt: -1, _id: -1 });
    });
  });

  describe('getClaimLetter', () => {
    it('returns the headline numbers and a signed URL for the State-signed file', async () => {
      batchUlbModel.aggregate.mockReturnValue(q([{ ulbs: 2, amount: 45_000_000 }]));
      batchModel.aggregate.mockReturnValue(q([{ ulbs: 9, amount: 310_000_000 }]));

      const detail = await service.getClaimLetter(String(batchId));

      expect(detail.signedClaimFile).toEqual({ name: 'Doc1.pdf', url: 'https://signed/file', sizeKb: 67 });
      expect(fileTokens.signFileUrlForSession).toHaveBeenCalledWith('a/b/Doc1.pdf', 'inline');
      expect(detail.summary).toEqual({
        claimAmountReceived: 130_000_000,
        totalCities: 4,
        exemptionsApplied: 2,
        exemptionAmount: 45_000_000,
        submittedClaimAmount: 310_000_000,
        submittedUlbs: 9,
      });
      expect(detail.state).toEqual({ id: String(tripura._id), name: 'Tripura' });
      expect(detail.batchNumber).toBe(1);
      expect(detail.om).toBeNull();
    });

    it("carries the letter's OM once it is generated", async () => {
      omModel.findOne.mockReturnValue(q({ status: 'GENERATED', refNo: 'OM/TR/2026-27/1' }));

      const detail = await service.getClaimLetter(String(batchId));

      expect(detail.om).toEqual({ status: 'GENERATED', refNo: 'OM/TR/2026-27/1' });
      expect(omModel.findOne).toHaveBeenCalledWith({
        claimLetter: batchId,
        status: { $in: ['GENERATED', 'SIGNED_UPLOADED'] },
      });
    });

    it("under SO review, offers SFC and GTC as the dialog shows them and lists the State's other letters there", async () => {
      batchModel.findOne.mockReturnValue(
        q(
          batch({
            currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
            soStateFormDecisions: [{ formId: 35, status: 'RETURNED' }],
          }),
        ),
      );
      formStatus.describeReturnableStateForms.mockResolvedValue([
        { formId: 22, returnable: false, lockReason: 'ACCEPTED', acceptedWithLetter: 'Claim Letter 1' },
        { formId: 35, returnable: true, lockReason: null, acceptedWithLetter: null },
      ]);
      const otherId = new Types.ObjectId();
      batchModel.find.mockReturnValue(q([{ _id: otherId, fileBaseName: 'CF_TR_2026-27_1-2' }]));

      const detail = await service.getClaimLetter(String(batchId));

      expect(detail.stateForms).toEqual([
        {
          formId: 22,
          name: 'SFC Status',
          returnable: false,
          lockReason: 'ACCEPTED',
          acceptedWithLetter: 'Claim Letter 1',
          rejectsExemption: false,
          exemptionStatus: null,
          soDecision: null,
        },
        {
          formId: 35,
          name: 'Grant Transfer Certificate',
          returnable: true,
          lockReason: null,
          acceptedWithLetter: null,
          rejectsExemption: false,
          exemptionStatus: null,
          soDecision: 'RETURNED',
        },
      ]);
      expect(detail.otherLettersUnderReview).toEqual([{ id: String(otherId), number: 'CF_TR_2026-27_1-2' }]);
      expect(batchUlbModel.countDocuments).toHaveBeenCalledWith({
        claimLetter: batchId,
        'soDecision.status': 'RETURNED',
        'soDecision.rowFormIds.0': { $exists: true },
      });
      expect(batchModel.find).toHaveBeenCalledWith(
        expect.objectContaining({ _id: { $ne: batchId }, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO }),
      );
    });

    it('offers no return items once the letter is past SO review', async () => {
      const detail = await service.getClaimLetter(String(batchId));

      expect(detail.stateForms).toEqual([]);
      expect(detail.otherLettersUnderReview).toEqual([]);
      expect(formStatus.describeReturnableStateForms).not.toHaveBeenCalled();
    });

    it('reports zeros when no ULB relied on an exemption and no letter counts as submitted', async () => {
      // A returned letter is not "submitted" itself, so with no other letter the submitted totals are zero.
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.RETURNED_BY_SO })));

      const { summary } = await service.getClaimLetter(String(batchId));

      expect(summary).toMatchObject({
        exemptionsApplied: 0,
        exemptionAmount: 0,
        submittedClaimAmount: 0,
        submittedUlbs: 0,
      });
    });

    it("sums the exemption ULBs' claims in this letter, and the State's submitted letters minus returned ones", async () => {
      await service.getClaimLetter(String(batchId));

      const [exemptionPipeline] = batchUlbModel.aggregate.mock.calls[0] as [Record<string, unknown>[]];
      expect(exemptionPipeline[0]).toEqual({
        $match: { claimLetter: batchId, 'appliedExemptionIds.0': { $exists: true } },
      });
      expect(exemptionPipeline[1]).toEqual({
        $group: { _id: null, ulbs: { $sum: 1 }, amount: { $sum: '$claimedAmount' } },
      });

      const [submittedPipeline] = batchModel.aggregate.mock.calls[0] as [{ $match: Record<string, unknown> }[]];
      const match = submittedPipeline[0].$match;
      expect(match).toMatchObject({ assemblyStatus: 'READY', supersededBy: null, installment: 1 });
      expect(match['currentFormStatus']).toEqual({
        $in: [
          FORM_STATUS.UNDER_REVIEW_BY_SO,
          FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
          FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
        ],
      });
    });

    it('has no file when the State attached none, and never signs an empty path', async () => {
      batchModel.findOne.mockReturnValue(q(batch({ signedClaimFile: null })));

      expect((await service.getClaimLetter(String(batchId))).signedClaimFile).toBeNull();
      expect(fileTokens.signFileUrlForSession).not.toHaveBeenCalled();
    });

    it('404s for a letter that is not listed (draft, decided or superseded)', async () => {
      batchModel.findOne.mockReturnValue(q(null));
      await expect(service.getClaimLetter(String(batchId))).rejects.toThrow(NotFoundException);
    });

    it('has no return details while the letter is not returned', async () => {
      expect((await service.getClaimLetter(String(batchId))).returnDetails).toBeNull();
      expect(history.findLatestRejection).not.toHaveBeenCalled();
    });

    it("summarises a returned letter's return: who, when, remarks and what it reopened", async () => {
      const [ulbA, ulbB] = [new Types.ObjectId(), new Types.ObjectId()];
      const form = new Types.ObjectId();
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.RETURNED_BY_SO })));
      history.findLatestRejection.mockResolvedValue({
        reason: 'Fix the elected body list',
        changedBy: { name: 'SO User' },
        changedAt: new Date('2026-10-30T10:00:00.000Z'),
        rejectedSourceRefs: [
          { formId: 23, formDocumentId: form, rowDocumentId: null, ulbId: null, remark: 'Fix the elected body list' },
          { formId: 23, formDocumentId: form, rowDocumentId: new Types.ObjectId(), ulbId: ulbA, remark: 'x' },
          { formId: 33, formDocumentId: new Types.ObjectId(), rowDocumentId: null, ulbId: ulbA, remark: 'Wrong IFSC' },
          { formId: 33, formDocumentId: new Types.ObjectId(), rowDocumentId: null, ulbId: ulbB, remark: 'Wrong IFSC' },
        ],
      });

      const { returnDetails } = await service.getClaimLetter(String(batchId));

      expect(history.findLatestRejection).toHaveBeenCalledWith(batchId);
      expect(returnDetails).toEqual({
        returnedAt: '2026-10-30T10:00:00.000Z',
        returnedBy: 'SO User',
        stateRemark: 'Fix the elected body list',
        stateForms: [{ formId: 23, ulbCount: 1 }],
        ulbForms: [{ formId: 33, ulbCount: 2 }],
        returnedUlbCount: 2,
      });
    });
  });

  describe('getClaimLetterUlbs', () => {
    const row = (name: string, exempt: boolean) => ({
      ulbId: new Types.ObjectId(),
      ulbSnapshot: { name, censusCode: '801523' },
      allocatedAmount: 32_500_000,
      claimedAmount: 32_500_000,
      appliedExemptionIds: exempt ? [new Types.ObjectId()] : [],
    });

    it("pages the letter's ULBs, flagging those that came in through an exemption", async () => {
      batchUlbModel.countDocuments.mockResolvedValue(2);
      batchUlbModel.find.mockReturnValue(q([row('Agartala Municipal Corporation', false), row('Dharmanagar', true)]));

      const result = await service.getClaimLetterUlbs(String(batchId), { limit: 20 });

      expect(result.pagination).toEqual({ page: 1, limit: 20, total: 2, totalPages: 1 });
      expect(result.items.map((i) => i.ulbStatus)).toEqual(['ELIGIBLE', 'ELIGIBLE_VIA_EXEMPTION']);
      expect(result.items[0]).toMatchObject({
        name: 'Agartala Municipal Corporation',
        installmentShare: 32_500_000,
        claimedAmount: 32_500_000,
        reviewStatusLabel: 'Under Review by MoHUA',
      });
    });

    it('searches by name or census code, escaping regex characters, and clamps a page past the end', async () => {
      batchUlbModel.countDocuments.mockResolvedValue(3);

      const result = await service.getClaimLetterUlbs(String(batchId), { search: 'Agar(tala', limit: 2, page: 9 });

      const filter = batchUlbModel.countDocuments.mock.calls[0][0] as { $or: { [k: string]: RegExp }[] };
      expect(filter.$or).toHaveLength(2);
      expect(filter.$or[0]['ulbSnapshot.name'].test('Agar(tala')).toBe(true);
      expect(result.pagination.page).toBe(2);
    });

    it('404s for a letter that is not listed', async () => {
      batchModel.findOne.mockReturnValue(q(null));
      await expect(service.getClaimLetterUlbs(String(batchId), {})).rejects.toThrow(NotFoundException);
    });

    it("carries each ULB's Elected Body term flag and the cutoff, and lists only the flagged ULBs when asked", async () => {
      const [ended, fine] = [row('Khowai', false), row('Melaghar', false)];
      const note = { state: 'ENDED', expiresOn: '2026-12-20', daysLeft: -2, afterSubmission: true };
      expiryService.describe.mockResolvedValue({
        expiry: { cutoff: '2027-01-31', flaggedCount: 1, flaggedUlbIds: [String(ended.ulbId)] },
        byUlb: new Map([[String(ended.ulbId), note]]),
      });
      batchUlbModel.find.mockReturnValue(q([ended, fine]));

      const result = await service.getClaimLetterUlbs(String(batchId), {
        expiryBefore: '2027-01-31',
        flaggedOnly: true,
      });

      expect(expiryService.describe).toHaveBeenCalledWith(expect.objectContaining({ _id: batchId }), '2027-01-31');
      expect(batchUlbModel.countDocuments.mock.calls[0][0]).toMatchObject({ ulbId: { $in: [ended.ulbId] } });
      expect(result.items.map((i) => i.expiry)).toEqual([note, null]);
      expect(result.expiry).toMatchObject({ cutoff: '2027-01-31', flaggedCount: 1 });
    });

    it('lists no ULB for "only flagged" once the letter has no term check (past SO approval)', async () => {
      expiryService.describe.mockResolvedValue({ expiry: null, byUlb: new Map() });

      await service.getClaimLetterUlbs(String(batchId), { flaggedOnly: true });

      expect(batchUlbModel.countDocuments.mock.calls[0][0]).toMatchObject({ ulbId: { $in: [] } });
    });

    it('on a returned letter, shows the status and reopened forms only for the ULBs the return touched', async () => {
      const [returned, untouched] = [row('Khowai', false), row('Melaghar', false)];
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.RETURNED_BY_SO })));
      batchUlbModel.find.mockReturnValue(q([returned, untouched]));
      history.findLatestRejection.mockResolvedValue({
        reason: null,
        changedBy: null,
        changedAt: new Date(),
        rejectedSourceRefs: [
          { formId: 30, formDocumentId: new Types.ObjectId(), rowDocumentId: null, ulbId: returned.ulbId, remark: 'r' },
          {
            formId: 23,
            formDocumentId: new Types.ObjectId(),
            rowDocumentId: new Types.ObjectId(),
            ulbId: returned.ulbId,
            remark: 'r',
          },
        ],
      });

      const { items } = await service.getClaimLetterUlbs(String(batchId), {});

      expect(items[0]).toMatchObject({ reviewStatus: FORM_STATUS.RETURNED_BY_SO, returnedFormIds: [30, 23] });
      expect(items[1]).toMatchObject({ reviewStatus: null, reviewStatusLabel: null, returnedFormIds: [] });
    });
  });

  describe('approve', () => {
    const approver = {
      _id: new Types.ObjectId().toString(),
      role: 'MoHUA',
      scope: 'MOHUA',
      accessLevel: null,
    } as never;

    beforeEach(() => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO })));
    });

    it('moves a letter under SO review to MoHUA review, moves its forms and logs it, in one transaction', async () => {
      const result = await service.approve(String(batchId), 3, '  All good  ', approver, '1.2.3.4', 'jest');

      const [filter, update] = batchModel.findOneAndUpdate.mock.calls[0];
      expect(filter).toMatchObject({
        _id: batchId,
        currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
        revision: 3,
        isAbandoned: false,
      });
      expect(update.$set).toMatchObject({
        currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
        mohuaRemarks: 'All good',
      });
      expect(update.$inc).toEqual({ revision: 1 });
      expect(formStatus.moveFormsToMohuaReview).toHaveBeenCalledWith(batchId, expect.anything(), session);
      expect(history.recordTransition).toHaveBeenCalledWith(
        expect.objectContaining({
          fromStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
          toStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
          actionSource: 'DIRECT_MOHUA_REVIEW',
          reason: 'All good',
          ipAddress: '1.2.3.4',
        }),
        session,
      );
      expect(session.commitTransaction).toHaveBeenCalled();
      expect(session.endSession).toHaveBeenCalled();
      expect(result.id).toBe(String(batchId));
    });

    it("clears the State's ULB Eligibility check once the approval commits, and not when it fails", async () => {
      await service.approve(String(batchId), 3, undefined, approver);
      expect(ulbEligibility.clearCache).toHaveBeenCalledWith(String(tripura._id), yearId);
      expect(session.commitTransaction.mock.invocationCallOrder[0]).toBeLessThan(
        ulbEligibility.clearCache.mock.invocationCallOrder[0],
      );

      ulbEligibility.clearCache.mockClear();
      session.commitTransaction.mockRejectedValueOnce(new Error('write conflict'));
      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow();
      expect(ulbEligibility.clearCache).not.toHaveBeenCalled();
    });

    it("takes the State's guard first in the transaction, so it can't interleave with a return or submit (ADR 0009)", async () => {
      const order: string[] = [];
      undoEligibility.touchClaimUndoGuard.mockImplementation(() => order.push('guard'));
      batchModel.findOneAndUpdate.mockImplementation(() => {
        order.push('letter');
        return q({ _id: batchId });
      });

      await service.approve(String(batchId), 3, undefined, approver);

      expect(order).toEqual(['guard', 'letter']);
      expect(undoEligibility.touchClaimUndoGuard).toHaveBeenCalledWith(
        tripura._id,
        expect.any(Types.ObjectId),
        session,
      );
    });

    it('turns a write conflict with another decision on the same State into a 409 to retry', async () => {
      undoEligibility.touchClaimUndoGuard.mockRejectedValue(Object.assign(new Error('WriteConflict'), { code: 112 }));

      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(
        "Another action on this State's claim letters is in progress. Please try again.",
      );
      expect(session.abortTransaction).toHaveBeenCalled();
    });

    it('keeps a failed commit retryable: no abort after the commit, still the 409', async () => {
      // As the driver does: a commit that fails still leaves no transaction to abort.
      session.commitTransaction.mockImplementation(() => {
        session.inTransaction.mockReturnValue(false);
        return Promise.reject(
          Object.assign(new Error('commit failed'), { errorLabels: ['TransientTransactionError'] }),
        );
      });

      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(
        "Another action on this State's claim letters is in progress. Please try again.",
      );
      expect(session.abortTransaction).not.toHaveBeenCalled();
    });

    it("copies the verified letter's ULBs into the OM rows, in the approval's transaction", async () => {
      const child = {
        _id: new Types.ObjectId(),
        state: tripura._id,
        year: new Types.ObjectId(yearId),
        installment: 1,
        ulbId: new Types.ObjectId(),
        ulbSnapshot: { name: 'Khowai' },
        allocatedAmount: 30,
        claimedAmount: 30,
      };
      batchUlbModel.find.mockReturnValue(q([child]));

      await service.approve(String(batchId), 3, undefined, approver);

      expect(omUlbModel.insertMany).toHaveBeenCalledWith(
        [expect.objectContaining({ claimLetter: batchId, claimLetterUlb: child._id, ulbId: child.ulbId, om: null })],
        { session },
      );
    });

    describe('a ULB whose OM row another letter already holds', () => {
      const otherLetter = new Types.ObjectId();
      const khowai = {
        _id: new Types.ObjectId(),
        state: tripura._id,
        year: new Types.ObjectId(yearId),
        installment: 1,
        ulbId: new Types.ObjectId(),
        ulbSnapshot: { name: 'Khowai Municipal Council' },
        allocatedAmount: 30,
        claimedAmount: 30,
      };
      const duplicateKey = Object.assign(new Error('E11000 duplicate key error collection: xvifc_om_ulbs'), {
        code: 11000,
      });

      beforeEach(() => {
        batchUlbModel.find.mockReturnValue(q([khowai]));
        omUlbModel.insertMany.mockRejectedValue(duplicateKey);
      });

      it('names the ULB and the letter holding its OM row, instead of the generic duplicate error', async () => {
        omUlbModel.find.mockReturnValue(q([{ ulbId: khowai.ulbId, claimLetter: otherLetter }]));
        batchModel.find.mockReturnValue(q([{ _id: otherLetter, batchNumber: 1, resubmissionNumber: 0 }]));

        const err = await service.approve(String(batchId), 3, undefined, approver).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).message).toBe(
          "Khowai Municipal Council is already in the OM list of Claim Letter 1 for this installment, so this letter can't " +
            'be approved. Please contact the CityFinance team.',
        );
        expect(omUlbModel.find).toHaveBeenCalledWith(
          expect.objectContaining({ installment: 1, ulbId: { $in: [khowai.ulbId] }, claimLetter: { $ne: batchId } }),
        );
        expect(session.abortTransaction).toHaveBeenCalled();
        expect(session.commitTransaction).not.toHaveBeenCalled();
      });

      it('says "another claim letter" when the holding letter no longer exists', async () => {
        omUlbModel.find.mockReturnValue(q([{ ulbId: khowai.ulbId, claimLetter: otherLetter }]));
        batchModel.find.mockReturnValue(q([]));

        await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(
          'Khowai Municipal Council is already in the OM list of another claim letter for this installment, so this ' +
            "letter can't be approved. Please contact the CityFinance team.",
        );
      });

      it('keeps the original error when no other letter holds an OM row of these ULBs', async () => {
        await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toBe(duplicateKey);
      });
    });

    it('refuses, and writes nothing, when the letter changed since the page loaded', async () => {
      batchModel.findOneAndUpdate.mockReturnValue(q(null));

      await expect(service.approve(String(batchId), 2, undefined, approver)).rejects.toThrow(ConflictException);

      expect(formStatus.moveFormsToMohuaReview).not.toHaveBeenCalled();
      expect(history.recordTransition).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it.each([FORM_STATUS.UNDER_REVIEW_BY_MOHUA, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA])(
      'is a no-op for a letter already past SO review (status %s)',
      async (currentFormStatus) => {
        batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus })));

        await service.approve(String(batchId), 3, undefined, approver);

        expect(connection.startSession).not.toHaveBeenCalled();
        expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
      },
    );

    it.each([FORM_STATUS.RETURNED_BY_SO, FORM_STATUS.RETURNED_BY_MOHUA])(
      'only approves a letter under SO review, not a returned one (status %s)',
      async (currentFormStatus) => {
        batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus })));

        await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(ConflictException);
      },
    );

    it('404s for a letter that is not listed', async () => {
      batchModel.findOne.mockReturnValue(q(null));

      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(NotFoundException);
    });

    it('refuses while any ULB is marked returned, and writes nothing', async () => {
      batchUlbModel.exists.mockResolvedValue({ _id: new Types.ObjectId() });

      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(ConflictException);

      expect(batchUlbModel.exists).toHaveBeenCalledWith({ claimLetter: batchId, 'soDecision.status': 'RETURNED' });
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    it('refuses a mark saved after the first check, read again inside the transaction', async () => {
      batchUlbModel.exists
        .mockReturnValueOnce(existsQ(null))
        .mockReturnValueOnce(existsQ({ _id: new Types.ObjectId() }));

      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(ConflictException);

      expect(undoEligibility.touchClaimUndoGuard).toHaveBeenCalled();
      expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('refuses an SFC or GTC mark saved after the first check, read again inside the transaction', async () => {
      batchModel.exists.mockReturnValueOnce(existsQ(null)).mockReturnValueOnce(existsQ({ _id: batchId }));

      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(
        MOHUA_CLAIM_LETTER_STATE_FORM_RETURNED_MESSAGE,
      );

      expect(undoEligibility.touchClaimUndoGuard).toHaveBeenCalled();
      expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('refuses while SFC or GTC is marked returned, and writes nothing', async () => {
      batchModel.exists.mockResolvedValue({ _id: batchId });

      await expect(service.approve(String(batchId), 3, undefined, approver)).rejects.toThrow(
        MOHUA_CLAIM_LETTER_STATE_FORM_RETURNED_MESSAGE,
      );

      expect(batchModel.exists).toHaveBeenCalledWith({ _id: batchId, 'soStateFormDecisions.status': 'RETURNED' });
      expect(connection.startSession).not.toHaveBeenCalled();
    });
  });

  describe('decideStateForm', () => {
    const so = { _id: new Types.ObjectId().toString(), role: 'MoHUA', scope: 'MOHUA', accessLevel: null } as never;
    /** The marks expression the pipeline update sets, after checking it only writes a letter still under SO review. */
    const setMarks = (): Record<string, unknown> => {
      const [filter, pipeline] = batchModel.updateOne.mock.calls[0] as unknown as [
        Record<string, unknown>,
        { $set: { soStateFormDecisions: Record<string, unknown> } }[],
      ];
      expect(filter).toEqual({ _id: batchId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO });
      return pipeline[0].$set.soStateFormDecisions;
    };
    /** Keeps every mark except the given form's. */
    const othersThan = (formId: number) => ({
      $filter: { input: { $ifNull: ['$soStateFormDecisions', []] }, cond: { $ne: ['$$this.formId', formId] } },
    });

    beforeEach(() => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO })));
    });

    it("saves a RETURNED mark on SFC, replacing only SFC's own mark", async () => {
      expect(await service.decideStateForm(String(batchId), 22, 'RETURNED', so)).toBe('RETURNED');

      expect(setMarks()).toEqual({
        $concatArrays: [othersThan(22), [expect.objectContaining({ formId: 22, status: 'RETURNED' })]],
      });
    });

    it('clears the mark for PENDING without checking returnability', async () => {
      expect(await service.decideStateForm(String(batchId), 35, 'PENDING', so)).toBeNull();

      expect(setMarks()).toEqual(othersThan(35));
      expect(formStatus.describeReturnableStateForms).not.toHaveBeenCalled();
    });

    it('refuses a form other than SFC/GTC, a locked form, and a letter not under SO review', async () => {
      await expect(service.decideStateForm(String(batchId), 23, 'APPROVED', so)).rejects.toThrow(BadRequestException);

      formStatus.describeReturnableStateForms.mockResolvedValue([
        { formId: 22, returnable: false, lockReason: 'ACCEPTED', acceptedWithLetter: 'Claim Letter 1' },
      ]);
      await expect(service.decideStateForm(String(batchId), 22, 'APPROVED', so)).rejects.toThrow(ConflictException);

      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA })));
      await expect(service.decideStateForm(String(batchId), 22, 'PENDING', so)).rejects.toThrow(ConflictException);
      expect(batchModel.updateOne).not.toHaveBeenCalled();
    });

    it('409s when the letter left SO review between the read and the write', async () => {
      batchModel.updateOne.mockReturnValue(q({ matchedCount: 0 }));

      await expect(service.decideStateForm(String(batchId), 35, 'APPROVED', so)).rejects.toThrow(ConflictException);
    });
  });

  describe('decideUlbs', () => {
    const so = { _id: new Types.ObjectId().toString(), role: 'MoHUA', scope: 'MOHUA', accessLevel: null } as never;
    const child = (name: string, extra: Record<string, unknown> = {}) => ({
      ulbId: new Types.ObjectId(),
      ulbSnapshot: { name },
      eligibilitySources: [],
      soDecision: null,
      ...extra,
    });
    const body = (ulbIds: string[]) => ({
      ulbIds,
      rowFormIds: [23],
      remark: '  Term ended, update the election details  ',
    });

    beforeEach(() => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO })));
    });

    it('marks every picked ULB in one write, leaving exemption and already-marked ULBs for the SO', async () => {
      const exemptionId = new Types.ObjectId();
      const [plain, exempt, marked] = [
        child('Khowai'),
        child('Dharmanagar', {
          eligibilitySources: [{ formId: 30, exemptionId, exemptionKind: 'DISCRETIONARY_ULB', formDocumentId: null }],
        }),
        child('Melaghar', {
          soDecision: { status: 'RETURNED', ulbFormIds: [33], rowFormIds: [], remark: 'Wrong IFSC' },
        }),
      ];
      batchUlbModel.find.mockReturnValue(q([plain, exempt, marked]));
      exemptionModel.find.mockReturnValue(
        q([{ _id: exemptionId, data: [{ formId: 30, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA }] }]),
      );

      const result = await service.decideUlbs(
        String(batchId),
        body([plain, exempt, marked].map((c) => String(c.ulbId))),
        so,
      );

      expect(batchUlbModel.bulkWrite).toHaveBeenCalledTimes(1);
      const ops = batchUlbModel.bulkWrite.mock.calls[0][0] as {
        updateOne: { filter: object; update: { $set: { soDecision: object } } };
      }[];
      expect(ops).toHaveLength(1);
      expect(ops[0].updateOne.filter).toEqual({
        claimLetter: batchId,
        ulbId: plain.ulbId,
        'soDecision.status': { $ne: 'RETURNED' },
      });
      expect(ops[0].updateOne.update.$set.soDecision).toMatchObject({
        status: 'RETURNED',
        ulbFormIds: [],
        rowFormIds: [23],
        rejectExemptionFormIds: [],
        remark: 'Term ended, update the election details',
      });
      expect(result.markedUlbIds).toEqual([String(plain.ulbId)]);
      expect(result.skipped.map((s) => s.name)).toEqual(['Dharmanagar', 'Melaghar']);
      expect(result.soDecision).toMatchObject({ status: 'RETURNED', rowFormIds: [23] });
    });

    it('pins the letter first and reports only the ULBs this mark landed on when another reviewer got some first', async () => {
      const [khowai, melaghar] = [child('Khowai'), child('Melaghar')];
      batchUlbModel.find
        .mockReturnValueOnce(q([khowai, melaghar]))
        // Read back inside the transaction: only Khowai carries this decision.
        .mockReturnValueOnce(q([{ ulbId: khowai.ulbId }]));
      batchUlbModel.bulkWrite.mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 });

      const result = await service.decideUlbs(
        String(batchId),
        body([khowai, melaghar].map((c) => String(c.ulbId))),
        so,
      );

      expect(batchModel.updateOne.mock.invocationCallOrder[0]).toBeLessThan(
        batchUlbModel.bulkWrite.mock.invocationCallOrder[0],
      );
      expect(batchUlbModel.bulkWrite.mock.calls[0][1]).toEqual({ session });
      const [readBack] = batchUlbModel.find.mock.calls[1] as [Record<string, unknown>];
      expect(readBack).toMatchObject({
        claimLetter: batchId,
        'soDecision.decidedBy': new Types.ObjectId(String((so as { _id: string })._id)),
      });
      expect(result.markedUlbIds).toEqual([String(khowai.ulbId)]);
      expect(result.skipped).toEqual([
        { ulbId: String(melaghar.ulbId), name: 'Melaghar', reason: 'Marked for return by another reviewer meanwhile.' },
      ]);
      expect(result.soDecision).not.toBeNull();
    });

    it('reads nothing back when every guarded write matched', async () => {
      const one = child('Khowai');
      batchUlbModel.find.mockReturnValue(q([one]));

      const result = await service.decideUlbs(String(batchId), body([String(one.ulbId)]), so);

      expect(batchUlbModel.find).toHaveBeenCalledTimes(1);
      expect(result.markedUlbIds).toEqual([String(one.ulbId)]);
    });

    it('marks nothing when the letter was decided meanwhile', async () => {
      const one = child('Khowai');
      batchUlbModel.find.mockReturnValue(q([one]));
      batchModel.updateOne.mockReturnValue(q({ matchedCount: 0 }));

      await expect(service.decideUlbs(String(batchId), body([String(one.ulbId)]), so)).rejects.toThrow(
        ConflictException,
      );
      expect(batchUlbModel.bulkWrite).not.toHaveBeenCalled();
    });

    it('writes nothing when every ULB is skipped', async () => {
      const marked = child('Melaghar', {
        soDecision: { status: 'RETURNED', ulbFormIds: [33], rowFormIds: [], remark: 'x' },
      });
      batchUlbModel.find.mockReturnValue(q([marked]));

      const result = await service.decideUlbs(String(batchId), body([String(marked.ulbId)]), so);

      expect(batchUlbModel.bulkWrite).not.toHaveBeenCalled();
      expect(result).toMatchObject({ markedUlbIds: [], soDecision: null });
    });

    it('needs a form, a letter under SO review, and every ULB in the letter', async () => {
      const one = child('Khowai');
      await expect(
        service.decideUlbs(String(batchId), { ulbIds: [String(one.ulbId)], remark: 'Term ended, update it' }, so),
      ).rejects.toThrow(BadRequestException);

      batchUlbModel.find.mockReturnValue(q([one]));
      await expect(
        service.decideUlbs(String(batchId), body([String(one.ulbId), new Types.ObjectId().toString()]), so),
      ).rejects.toThrow(NotFoundException);

      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA })));
      await expect(service.decideUlbs(String(batchId), body([String(one.ulbId)]), so)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('decideUlb', () => {
    const so = { _id: new Types.ObjectId().toString(), role: 'MoHUA', scope: 'MOHUA', accessLevel: null } as never;
    const ulbId = new Types.ObjectId().toString();

    beforeEach(() => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO })));
    });

    it("saves a RETURNED mark with the ULB's forms, rows and trimmed remark, without changing the letter", async () => {
      const result = await service.decideUlb(
        String(batchId),
        ulbId,
        { status: 'RETURNED', ulbFormIds: [33], rowFormIds: [23], remark: '  Wrong IFSC  ' },
        so,
      );

      const [filter, update] = batchUlbModel.updateOne.mock.calls[0];
      expect(filter).toEqual({ claimLetter: batchId, ulbId: new Types.ObjectId(ulbId) });
      expect(update.$set.soDecision).toMatchObject({
        status: 'RETURNED',
        ulbFormIds: [33],
        rowFormIds: [23],
        remark: 'Wrong IFSC',
      });
      expect(result).toMatchObject({ status: 'RETURNED', remark: 'Wrong IFSC' });
      expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('saves the mark in a transaction that first pins the letter under SO review, leaving its revision alone', async () => {
      await service.decideUlb(String(batchId), ulbId, { status: 'PENDING' }, so);

      const [pinFilter, pinUpdate] = batchModel.updateOne.mock.calls[0];
      expect(pinFilter).toEqual({
        _id: batchId,
        currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
        isAbandoned: false,
      });
      expect(Object.keys(pinUpdate.$set)).toEqual(['soMarksUpdatedAt']);
      expect(pinUpdate.$inc).toBeUndefined();
      expect(batchModel.updateOne.mock.calls[0][2]).toMatchObject({ session });
      expect(batchUlbModel.updateOne.mock.calls[0][2]).toEqual({ session });
      expect(batchModel.updateOne.mock.invocationCallOrder[0]).toBeLessThan(
        batchUlbModel.updateOne.mock.invocationCallOrder[0],
      );
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('refuses the mark, writing nothing, when another reviewer decided the letter meanwhile', async () => {
      batchModel.updateOne.mockReturnValue(q({ matchedCount: 0 }));

      await expect(service.decideUlb(String(batchId), ulbId, { status: 'PENDING' }, so)).rejects.toThrow(
        /decided meanwhile/,
      );
      expect(batchUlbModel.updateOne).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.endSession).toHaveBeenCalled();
    });

    it('turns a write conflict with an approve or return in flight into the retryable busy 409', async () => {
      batchModel.updateOne.mockReturnValue({ exec: jest.fn().mockRejectedValue({ code: 112 }) });

      await expect(service.decideUlb(String(batchId), ulbId, { status: 'PENDING' }, so)).rejects.toThrow(/in progress/);
      expect(batchUlbModel.updateOne).not.toHaveBeenCalled();
    });

    it('clears the mark for PENDING', async () => {
      expect(await service.decideUlb(String(batchId), ulbId, { status: 'PENDING' }, so)).toBeNull();
      expect(batchUlbModel.updateOne.mock.calls[0][1]).toEqual({ $set: { soDecision: null } });
    });

    it('needs a form for RETURNED, a letter under SO review, and a ULB in the letter', async () => {
      await expect(service.decideUlb(String(batchId), ulbId, { status: 'RETURNED' }, so)).rejects.toThrow(
        BadRequestException,
      );

      batchUlbModel.updateOne.mockReturnValue(q({ matchedCount: 0 }));
      await expect(service.decideUlb(String(batchId), ulbId, { status: 'PENDING' }, so)).rejects.toThrow(
        NotFoundException,
      );

      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA })));
      await expect(service.decideUlb(String(batchId), ulbId, { status: 'PENDING' }, so)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('returnForCorrection', () => {
    const so = { _id: new Types.ObjectId().toString(), role: 'MoHUA', scope: 'MOHUA', accessLevel: null } as never;
    const ulbId = new Types.ObjectId();
    const dto = (extra: Record<string, unknown> = {}) =>
      ({ expectedRevision: 3, stateFormIds: [22], stateRemark: ' Fix the SFC status ', ...extra }) as never;
    const returnedUlb = {
      ulbId,
      soDecision: { status: 'RETURNED', ulbFormIds: [33], rowFormIds: [23], remark: 'Wrong IFSC' },
    };

    beforeEach(() => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO })));
      batchUlbModel.find.mockReturnValue(q([returnedUlb]));
    });

    it('refuses, writing nothing, when the marks changed between the read and the transaction', async () => {
      const other = { ulbId: new Types.ObjectId(), soDecision: { status: 'RETURNED', decidedAt: new Date() } };
      batchUlbModel.find.mockReturnValueOnce(q([returnedUlb])).mockReturnValueOnce(q([returnedUlb, other]));

      await expect(service.returnForCorrection(String(batchId), dto(), so)).rejects.toThrow(
        /changed while you were returning/,
      );

      expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(formStatus.returnFormsForCorrection).not.toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it('refuses when a mark was redone meanwhile (same ULB, a newer decision)', async () => {
      const decidedAt = new Date('2026-12-28T10:00:00.000Z');
      const before = { ...returnedUlb, soDecision: { ...returnedUlb.soDecision, decidedAt } };
      const redone = { ulbId, soDecision: { decidedAt: new Date('2026-12-28T10:05:00.000Z') } };
      batchUlbModel.find.mockReturnValueOnce(q([before])).mockReturnValueOnce(q([redone]));

      await expect(service.returnForCorrection(String(batchId), dto(), so)).rejects.toThrow(ConflictException);
      expect(batchModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it("clears the State's ULB Eligibility check once the return commits", async () => {
      await service.returnForCorrection(String(batchId), dto(), so);
      expect(ulbEligibility.clearCache).toHaveBeenCalledWith(String(tripura._id), yearId);
      expect(session.commitTransaction.mock.invocationCallOrder[0]).toBeLessThan(
        ulbEligibility.clearCache.mock.invocationCallOrder[0],
      );
    });

    it('closes the letter (16, slot freed), releases its locks, reopens each marked ULB and the picked State items, in one transaction', async () => {
      const reopened = [
        { formId: 22, formDocumentId: new Types.ObjectId(), rowDocumentId: null, ulbId: null, remark: 'x' },
      ];
      formStatus.returnFormsForCorrection.mockResolvedValue(reopened);

      await service.returnForCorrection(String(batchId), dto(), so, '1.2.3.4', 'jest');

      expect(batchUlbModel.find).toHaveBeenCalledWith({ claimLetter: batchId, 'soDecision.status': 'RETURNED' });
      const [filter, update] = batchModel.findOneAndUpdate.mock.calls[0];
      expect(filter).toMatchObject({
        currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
        revision: 3,
        isAbandoned: false,
      });
      expect(update.$set).toMatchObject({
        currentFormStatus: FORM_STATUS.RETURNED_BY_SO,
        isAbandoned: true,
        mohuaRemarks: 'Fix the SFC status',
      });
      expect(update.$inc).toEqual({ revision: 1 });
      expect(lockModel.deleteMany).toHaveBeenCalledWith({ claimLetter: batchId, lockState: 'ACTIVE' }, { session });
      expect(formStatus.returnFormsForCorrection).toHaveBeenCalledWith(
        batchId,
        {
          ulbReturns: [
            {
              ulbId,
              ulbFormIds: [33],
              rowFormIds: [23],
              remark: 'Wrong IFSC',
              decision: expect.objectContaining({ status: 'RETURNED', note: 'Wrong IFSC' }) as unknown,
            },
          ],
          stateFormIds: [22],
          stateRemark: 'Fix the SFC status',
        },
        expect.objectContaining({ status: 'RETURNED', note: 'Fix the SFC status' }),
        session,
      );
      expect(history.recordTransition).toHaveBeenCalledWith(
        expect.objectContaining({
          fromStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
          toStatus: FORM_STATUS.RETURNED_BY_SO,
          actionSource: 'CLAIM_LETTER_REJECTION',
          rejectedSourceRefs: reopened,
        }),
        session,
      );
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('emails the State and the returned ULBs after the return committed, naming every returned item', async () => {
      stateModel.findById.mockReturnValue(q({ code: 'TR' }));

      await service.returnForCorrection(String(batchId), dto(), so);

      expect(returnNotifications.notifyClaimLetterReturned).toHaveBeenCalledWith({
        stateId: expect.anything() as unknown,
        refNo: expect.stringMatching(/^CL\/TR\/2026-27\/1-/) as unknown,
        alsoReturned: null,
        stateRemark: 'Fix the SFC status',
        stateItems: ['SFC Status'],
        ulbs: [
          { ulbId, items: ['Elected Body Status', 'Bank Account'], ownForms: ['Bank Account'], remark: 'Wrong IFSC' },
        ],
      });
      expect(returnNotifications.notifyClaimLetterReturned.mock.invocationCallOrder[0]).toBeGreaterThan(
        session.commitTransaction.mock.invocationCallOrder[0],
      );
    });

    it('names a resubmitted letter by its -R ref no in the email', async () => {
      stateModel.findById.mockReturnValue(q({ code: 'TR' }));
      batchModel.findOne.mockReturnValue(
        q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO, resubmissionNumber: 1 })),
      );

      await service.returnForCorrection(String(batchId), dto(), so);

      expect(returnNotifications.notifyClaimLetterReturned).toHaveBeenCalledWith(
        expect.objectContaining({ refNo: expect.stringMatching(/^CL\/TR\/2026-27\/1-\d-R1$/) as unknown }),
      );
    });

    it('still returns the letter when the ref-no lookup for the email fails', async () => {
      // Only the email's lookup fails; the letter read after the return still works.
      stateModel.findById.mockImplementationOnce(() => {
        throw new Error('db down');
      });

      await expect(service.returnForCorrection(String(batchId), dto(), so)).resolves.toBeDefined();
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('refuses, and writes nothing else, when the letter changed since the page loaded', async () => {
      batchModel.findOneAndUpdate.mockReturnValue(q(null));

      await expect(service.returnForCorrection(String(batchId), dto(), so)).rejects.toThrow(ConflictException);

      expect(lockModel.deleteMany).not.toHaveBeenCalled();
      expect(formStatus.returnFormsForCorrection).not.toHaveBeenCalled();
      expect(session.abortTransaction).toHaveBeenCalled();
    });

    describe("a State form reaches the State's other letters (ADR 0009)", () => {
      const sfcRef = {
        formId: 22,
        formDocumentId: new Types.ObjectId(),
        rowDocumentId: null,
        ulbId: null,
        remark: 'x',
      };
      const sibling = { _id: new Types.ObjectId(), batchNumber: 2, resubmissionNumber: 0, version: 1 };

      beforeEach(() => {
        formStatus.returnFormsForCorrection.mockResolvedValue([sfcRef]);
        batchModel.find.mockReturnValue(q([sibling]));
        batchModel.updateMany.mockResolvedValue({ modifiedCount: 1 });
        stateModel.findById.mockReturnValue(q({ code: 'TR' }));
      });

      it('accepts the affected letter ids in upper-case hex', async () => {
        await expect(
          service.returnForCorrection(
            String(batchId),
            dto({ affectedLetterIds: [String(sibling._id).toUpperCase()] }),
            so,
          ),
        ).resolves.toBeDefined();
        expect(batchModel.updateMany).toHaveBeenCalled();
      });

      it("returns every other letter under SO review with it, and removes the drafts' signed letters", async () => {
        await service.returnForCorrection(
          String(batchId),
          dto({ affectedLetterIds: [String(sibling._id)] }),
          so,
          '1.2.3.4',
          'jest',
        );

        expect(undoEligibility.touchClaimUndoGuard).toHaveBeenCalledWith(
          tripura._id,
          expect.any(Types.ObjectId),
          session,
        );
        expect(batchModel.find).toHaveBeenCalledWith(
          expect.objectContaining({
            state: tripura._id,
            installment: 1,
            _id: { $ne: batchId },
            currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
            isAbandoned: false,
          }),
        );
        const [siblings, drafts, signedDrafts] = batchModel.updateMany.mock.calls;
        expect(siblings[0]).toEqual({
          _id: { $in: [sibling._id] },
          currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
          isAbandoned: false,
        });
        const info = {
          claimLetter: batchId,
          letterName: 'Claim Letter 1',
          letterRef: 'CF_TR_2026-27_1',
          formIds: [22],
          formNames: ['SFC Status'],
          signedFileRemoved: false,
          at: expect.any(Date) as unknown,
        };
        expect(siblings[1].$set).toMatchObject({
          currentFormStatus: FORM_STATUS.RETURNED_BY_SO,
          isAbandoned: true,
          mohuaRemarks: 'Fix the SFC status',
          returnedWith: info,
        });
        expect(lockModel.deleteMany).toHaveBeenCalledWith(
          { claimLetter: { $in: [sibling._id] }, lockState: 'ACTIVE' },
          { session },
        );
        expect(history.recordTransitions).toHaveBeenCalledWith(
          [
            expect.objectContaining({
              claimLetter: sibling._id,
              batchNumber: 2,
              fromStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
              toStatus: FORM_STATUS.RETURNED_BY_SO,
              actionSource: 'DEPENDENCY_INVALIDATION',
              rejectedSourceRefs: [sfcRef],
            }),
          ],
          session,
        );
        // Unsigned drafts get the notice first, except one an earlier return already took the signed letter from (it
        // keeps that notice); signed ones then lose the signed letter and the merged PDF.
        expect(drafts[0]).toMatchObject({
          currentFormStatus: FORM_STATUS.IN_PROGRESS,
          signedClaimFile: null,
          'stateFormReturnNotice.signedFileRemoved': { $ne: true },
        });
        expect(drafts[1].$set).toEqual({ stateFormReturnNotice: info });
        expect(signedDrafts[0]).toMatchObject({ signedClaimFile: { $ne: null } });
        expect(signedDrafts[1].$set).toMatchObject({
          signedClaimFile: null,
          finalClaimPdf: null,
          stateFormReturnNotice: { ...info, signedFileRemoved: true },
        });
        expect(session.commitTransaction).toHaveBeenCalled();
        expect(returnNotifications.notifyClaimLetterReturned).toHaveBeenCalledWith(
          expect.objectContaining({
            alsoReturned: { refNos: ['CL/TR/2026-27/1-2'], formNames: ['SFC Status'] },
          }),
        );
      });

      it('also follows a ULB row return, which reopens the whole State form', async () => {
        const rowRef = { formId: 23, formDocumentId: new Types.ObjectId(), rowDocumentId: new Types.ObjectId(), ulbId };
        const formRef = { formId: 23, formDocumentId: rowRef.formDocumentId, rowDocumentId: null, ulbId: null };
        formStatus.returnFormsForCorrection.mockResolvedValue([rowRef, formRef]);

        await service.returnForCorrection(
          String(batchId),
          dto({ stateFormIds: [], affectedLetterIds: [String(sibling._id)] }),
          so,
        );

        expect(batchModel.updateMany.mock.calls[0][1].$set).toMatchObject({
          returnedWith: expect.objectContaining({ formIds: [23], formNames: ['Elected Body Status'] }) as unknown,
        });
      });

      it('refuses, writing nothing, when the letters under SO review differ from those the dialog listed', async () => {
        await expect(service.returnForCorrection(String(batchId), dto({ affectedLetterIds: [] }), so)).rejects.toThrow(
          'Another claim letter of this State was submitted or decided while you were reviewing.',
        );

        expect(batchModel.updateMany).not.toHaveBeenCalled();
        expect(session.abortTransaction).toHaveBeenCalled();
        expect(session.commitTransaction).not.toHaveBeenCalled();
      });

      it('leaves the other letters alone when only a ULB form or the claim letter is returned', async () => {
        formStatus.returnFormsForCorrection.mockResolvedValue([
          { formId: 33, formDocumentId: new Types.ObjectId(), rowDocumentId: null, ulbId, remark: 'x' },
        ]);

        await service.returnForCorrection(String(batchId), dto({ stateFormIds: [26] }), so);

        expect(batchModel.updateMany).not.toHaveBeenCalled();
        expect(history.recordTransitions).not.toHaveBeenCalled();
        expect(returnNotifications.notifyClaimLetterReturned).toHaveBeenCalledWith(
          expect.objectContaining({ alsoReturned: null }),
        );
      });

      it('refuses SFC once an approval accepted it, as a conflict so the page reloads, before anything is written', async () => {
        formStatus.describeReturnableStateForms.mockResolvedValue([
          { formId: 22, returnable: false, lockReason: 'ACCEPTED', acceptedWithLetter: 'Claim Letter 1' },
          { formId: 35, returnable: true, lockReason: null, acceptedWithLetter: null },
        ]);

        const err = await service.returnForCorrection(String(batchId), dto(), so).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).message).toBe(
          'SFC Status was accepted with Claim Letter 1 and can no longer be returned.',
        );
        expect(connection.startSession).not.toHaveBeenCalled();
      });

      it.each([
        ['ACCEPTED', null, 'SFC Status was already accepted and can no longer be returned.'],
        [
          'EXEMPTED',
          null,
          "This letter relies on the State's exemption for SFC Status, so there is no form to return.",
        ],
        ['NOT_IN_REVIEW', null, "SFC Status is not under review with this letter, so it can't be returned with it."],
      ])(
        'refuses SFC the dialog shows as %s, with the same reason',
        async (lockReason, acceptedWithLetter, message) => {
          formStatus.describeReturnableStateForms.mockResolvedValue([
            { formId: 22, returnable: false, lockReason, acceptedWithLetter },
            { formId: 35, returnable: true, lockReason: null, acceptedWithLetter: null },
          ]);

          await expect(service.returnForCorrection(String(batchId), dto(), so)).rejects.toThrow(message);
          expect(connection.startSession).not.toHaveBeenCalled();
        },
      );
    });

    it('needs a ULB marked returned or a State item picked', async () => {
      batchUlbModel.find.mockReturnValue(q([]));

      await expect(service.returnForCorrection(String(batchId), dto({ stateFormIds: [] }), so)).rejects.toThrow(
        BadRequestException,
      );
      expect(connection.startSession).not.toHaveBeenCalled();
    });

    it('is a no-op for a letter already returned, and refuses one past SO review', async () => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.RETURNED_BY_SO })));
      await service.returnForCorrection(String(batchId), dto(), so);
      expect(connection.startSession).not.toHaveBeenCalled();

      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA })));
      await expect(service.returnForCorrection(String(batchId), dto(), so)).rejects.toThrow(ConflictException);
    });
  });

  describe('"Eligible via exemption" ULBs', () => {
    const so = { _id: new Types.ObjectId().toString(), role: 'MoHUA', scope: 'MOHUA', accessLevel: null } as never;
    const ulbId = new Types.ObjectId();
    const exemptionId = new Types.ObjectId();
    const formDocumentId = new Types.ObjectId();
    const exemptChild = () => ({
      ulbId,
      eligibilitySources: [
        { formId: 23, formDocumentId, exemptionId, exemptionKind: 'DISCRETIONARY_ULB' },
        // An automatic new-ULB exemption has no request: MoHUA has nothing to decide.
        { formId: 30, formDocumentId: null, exemptionId: null, exemptionKind: 'AUTO_NEW_ULB_STUB' },
      ],
    });
    const exemptionAt = (currentFormStatus: number) =>
      exemptionModel.find.mockReturnValue(q([{ _id: exemptionId, data: [{ formId: 23, currentFormStatus }] }]));

    beforeEach(() => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO })));
    });

    it("lists each ULB's own exemptions with their live status", async () => {
      batchUlbModel.find.mockReturnValue(
        q([{ ...exemptChild(), ulbSnapshot: { name: 'Test TT' }, allocatedAmount: 1, claimedAmount: 1 }]),
      );
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);

      const { items } = await service.getClaimLetterUlbs(String(batchId), {});

      expect(items[0].exemptions).toEqual([
        { formId: 23, exemptionId: String(exemptionId), status: FORM_STATUS.UNDER_REVIEW_BY_MOHUA, request: null },
      ]);
    });

    it('shows what the State filed, whatever was decided, and never for the automatic exemption', async () => {
      const submittedAt = new Date('2026-12-10T10:00:00.000Z');
      const request = { ground: 'Election', details: 'Held on 12 Aug', document: { name: 'SEC.pdf', url: 'signed' } };
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO, submittedAt })));
      batchUlbModel.find.mockReturnValue(
        q([{ ...exemptChild(), ulbSnapshot: { name: 'Test TT' }, allocatedAmount: 1, claimedAmount: 1 }]),
      );
      exemptionRequests.resolve.mockResolvedValue(new Map([[`${String(ulbId)}:23`, request]]));

      for (const status of [
        FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
        FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
        FORM_STATUS.RETURNED_BY_MOHUA,
      ]) {
        exemptionAt(status);
        const { items } = await service.getClaimLetterUlbs(String(batchId), {});
        expect(items[0].exemptions).toEqual([{ formId: 23, exemptionId: String(exemptionId), status, request }]);
      }
      // As filed when the letter was submitted; form 30 is automatic, so it has no request to read.
      expect(exemptionRequests.resolve).toHaveBeenLastCalledWith(
        yearId,
        [{ ulbId: String(ulbId), formId: 23 }],
        submittedAt,
      );
    });

    it('explains the automatic exemptions the letter recorded, without changing how the ULB is reviewed', async () => {
      const why = { constitutedOn: null, gazetteNumber: '462', forms: ['Audited'], document: null };
      const [autoOnly, filed] = [new Types.ObjectId(), new Types.ObjectId()];
      const row = (id: Types.ObjectId, eligibilitySources?: object[]) => ({
        ulbId: id,
        ulbSnapshot: { name: 'Test' },
        allocatedAmount: 1,
        claimedAmount: 1,
        eligibilitySources,
      });
      batchUlbModel.find.mockReturnValue(
        q([
          row(ulbId, exemptChild().eligibilitySources),
          row(autoOnly, [
            { formId: 30, exemptionId: null, exemptionKind: 'AUTO_NEW_ULB_STUB' },
            { formId: 36, exemptionId: null, exemptionKind: 'AUTO_NEW_ULB_NO_DOCUMENT' },
          ]),
          row(filed, [{ formId: 30, exemptionId: null, exemptionKind: null }]),
          // A letter from before sources were recorded.
          row(new Types.ObjectId()),
        ]),
      );
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
      autoExemptions.resolve.mockResolvedValue(new Map([[String(autoOnly), why]]));

      const { items } = await service.getClaimLetterUlbs(String(batchId), {});

      // The requested form 23 is left to its own card.
      const [[asked]] = autoExemptions.resolve.mock.calls as [[{ formIds: number[] }[]]];
      expect(asked.map((ref) => ref.formIds)).toEqual([[30], [30, 36], [], []]);
      expect(items.map((i) => i.autoExemption)).toEqual([null, why, null, null]);
      expect(items[1]).toMatchObject({ ulbStatus: 'ELIGIBLE', exemptions: [] });
    });

    it('marks an exemption for rejection only while it is under review, with a remark, and never its forms', async () => {
      batchUlbModel.findOne.mockReturnValue(q(exemptChild()));
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
      const decide = (dto: Record<string, unknown>) =>
        service.decideUlb(String(batchId), String(ulbId), { status: 'RETURNED', ...dto } as never, so);

      await decide({ rejectExemptionFormIds: [23], remark: ' Election not held ' });
      expect(batchUlbModel.updateOne.mock.calls[0][1].$set.soDecision).toMatchObject({
        rejectExemptionFormIds: [23],
        remark: 'Election not held',
      });

      await expect(decide({ rejectExemptionFormIds: [23] })).rejects.toThrow(BadRequestException);
      await expect(decide({ ulbFormIds: [33] })).rejects.toThrow(BadRequestException);
      await expect(decide({ rejectExemptionFormIds: [30], remark: 'x' })).rejects.toThrow(BadRequestException);

      exemptionAt(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA);
      await expect(decide({ rejectExemptionFormIds: [23], remark: 'x' })).rejects.toThrow(ConflictException);
    });

    it("approving the letter approves every exemption still under review, inside the letter's transaction", async () => {
      batchUlbModel.find.mockReturnValue(q([exemptChild()]));
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);

      await service.approve(String(batchId), 3, undefined, so, '1.2.3.4', 'jest');

      expect(exemptionService.approve).toHaveBeenCalledTimes(1);
      expect(exemptionService.approve).toHaveBeenCalledWith(String(exemptionId), 23, so, '1.2.3.4', 'jest', session);
      expect(exemptionService.approve.mock.invocationCallOrder[0]).toBeGreaterThan(
        session.startTransaction.mock.invocationCallOrder[0],
      );
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('rolls the whole approval back when an exemption approval fails, so nothing is left decided', async () => {
      batchUlbModel.find.mockReturnValue(q([exemptChild()]));
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
      exemptionService.approve.mockRejectedValue(new ConflictException('form moved on'));

      await expect(service.approve(String(batchId), 3, undefined, so)).rejects.toThrow(ConflictException);
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
      expect(formStatus.moveFormsToMohuaReview).not.toHaveBeenCalled();
    });

    it('rolls the exemption approvals back when a later step of the approval fails', async () => {
      batchUlbModel.find.mockReturnValue(q([exemptChild()]));
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
      formStatus.moveFormsToMohuaReview.mockRejectedValue(new ConflictException('a form changed'));

      await expect(service.approve(String(batchId), 3, undefined, so)).rejects.toThrow('a form changed');
      expect(exemptionService.approve).toHaveBeenCalledWith(String(exemptionId), 23, so, '', '', session);
      expect(session.abortTransaction).toHaveBeenCalled();
      expect(session.commitTransaction).not.toHaveBeenCalled();
    });

    it("re-checks term expiry as of the letter's submit time, so a term ending after submit does not block", async () => {
      await service.approve(String(batchId), 3, undefined, so);

      expect(eligibility.recheckClaimLetter).toHaveBeenCalledWith(expect.objectContaining({ _id: batchId }), {
        asOf: new Date('2026-10-26T07:03:52.868Z'),
      });
    });

    it('refuses to approve a letter whose conditions no longer hold, before deciding anything', async () => {
      batchUlbModel.find.mockReturnValue(q([exemptChild()]));
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
      eligibility.recheckClaimLetter.mockResolvedValue({
        failedStateConditions: [],
        ineligibleUlbs: [
          { ulbId: String(ulbId), name: 'Khowai', reason: 'NOT_ELIGIBLE' },
          { ulbId: 'other', name: 'Melaghar', reason: 'NOT_ACTIVE' },
        ],
      });

      await expect(service.approve(String(batchId), 3, undefined, so)).rejects.toThrow(
        /2 ULB\(s\) no longer meet the conditions: Khowai, Melaghar \(no longer active\)\. Return the letter instead\./,
      );
      expect(connection.startSession).not.toHaveBeenCalled();
      expect(exemptionService.approve).not.toHaveBeenCalled();
    });

    describe('returning the letter', () => {
      const marked = () => ({
        ...exemptChild(),
        soDecision: {
          status: 'RETURNED',
          ulbFormIds: [],
          rowFormIds: [],
          rejectExemptionFormIds: [23],
          remark: 'No election',
        },
      });
      const dto = { expectedRevision: 3, stateFormIds: [] } as never;

      beforeEach(() => batchUlbModel.find.mockReturnValue(q([marked()])));

      it('rejects the picked exemption with the ULB remark and records it in the history', async () => {
        exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);

        await service.returnForCorrection(String(batchId), dto, so, '1.2.3.4', 'jest');

        expect(exemptionService.reject).toHaveBeenCalledTimes(1);
        expect(exemptionService.reject).toHaveBeenCalledWith(
          String(exemptionId),
          23,
          'No election',
          so,
          '1.2.3.4',
          'jest',
          session,
        );
        expect(history.recordTransition).toHaveBeenCalledWith(
          expect.objectContaining({
            // Flagged as an exemption rejection on the history row itself, so the State's summary never depends on
            // the ULB's SO mark staying as it was.
            rejectedSourceRefs: [
              { formId: 23, formDocumentId, rowDocumentId: null, ulbId, remark: 'No election', exemption: true },
            ],
          }),
          session,
        );
      });

      it('rolls the exemption rejection back when the return fails, so a retry rejects it once', async () => {
        exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
        formStatus.returnFormsForCorrection.mockRejectedValueOnce(new Error('write failed'));

        await expect(service.returnForCorrection(String(batchId), dto, so)).rejects.toThrow('write failed');
        expect(exemptionService.reject).toHaveBeenCalledWith(
          String(exemptionId),
          23,
          'No election',
          so,
          '',
          '',
          session,
        );
        expect(session.abortTransaction).toHaveBeenCalled();
        expect(session.commitTransaction).not.toHaveBeenCalled();
      });

      it('skips an exemption already rejected (a retry), and stops on one approved meanwhile', async () => {
        exemptionAt(FORM_STATUS.RETURNED_BY_MOHUA);
        await service.returnForCorrection(String(batchId), dto, so);
        expect(exemptionService.reject).not.toHaveBeenCalled();

        connection.startSession.mockClear();
        exemptionAt(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA);
        await expect(service.returnForCorrection(String(batchId), dto, so)).rejects.toThrow(ConflictException);
        expect(connection.startSession).not.toHaveBeenCalled();
      });
    });
  });

  describe("the State's own exemption (SFC for the Entire State)", () => {
    const so = { _id: new Types.ObjectId().toString(), role: 'MoHUA', scope: 'MOHUA', accessLevel: null } as never;
    const exemptionId = new Types.ObjectId();
    const exemptedSfc = { formId: 22, returnable: false, lockReason: 'EXEMPTED', acceptedWithLetter: null };
    const gtc = { formId: 35, returnable: true, lockReason: null, acceptedWithLetter: null };
    const exemptionAt = (currentFormStatus: number) =>
      exemptionModel.find.mockReturnValue(q([{ _id: exemptionId, data: [{ formId: 22, currentFormStatus }] }]));
    const dto = { expectedRevision: 3, stateFormIds: [22, 35], stateRemark: 'SFC was never constituted' } as never;

    beforeEach(() => {
      batchModel.findOne.mockReturnValue(q(batch({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_SO })));
      formStatus.describeReturnableStateForms.mockResolvedValue([
        { ...exemptedSfc, stateExemptionId: exemptionId },
        { ...gtc, stateExemptionId: null },
      ]);
    });

    it('offers SFC to the SO while the request is under review, and says how it was decided once it is not', async () => {
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);
      const pending = await service.getClaimLetter(String(batchId));
      expect(pending.stateForms[0]).toEqual({
        formId: 22,
        name: 'SFC Status',
        returnable: true,
        lockReason: null,
        acceptedWithLetter: null,
        rejectsExemption: true,
        exemptionStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
        soDecision: null,
      });

      exemptionAt(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA);
      const decided = await service.getClaimLetter(String(batchId));
      expect(decided.stateForms[0]).toMatchObject({
        returnable: false,
        lockReason: 'EXEMPTED',
        rejectsExemption: false,
        exemptionStatus: FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
      });
    });

    it('a return with SFC picked rejects the request in the transaction and reopens only the real forms', async () => {
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);

      await service.returnForCorrection(String(batchId), dto, so, '1.2.3.4', 'jest');

      expect(exemptionService.reject).toHaveBeenCalledWith(
        String(exemptionId),
        22,
        'SFC was never constituted',
        so,
        '1.2.3.4',
        'jest',
        session,
      );
      expect(formStatus.returnFormsForCorrection).toHaveBeenCalledWith(
        batchId,
        expect.objectContaining({ stateFormIds: [35] }),
        expect.anything(),
        session,
      );
      expect(history.recordTransition.mock.calls[0][0].rejectedSourceRefs).toContainEqual(
        expect.objectContaining({ formId: 22, formDocumentId: exemptionId, rowDocumentId: null }),
      );
      expect(session.commitTransaction).toHaveBeenCalled();
    });

    it('refuses SFC once the request was decided, before anything is written', async () => {
      exemptionAt(FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA);

      await expect(service.returnForCorrection(String(batchId), dto, so)).rejects.toThrow(ConflictException);
      expect(connection.startSession).not.toHaveBeenCalled();
      expect(exemptionService.reject).not.toHaveBeenCalled();
    });

    it("approving the letter approves the State's request still under review, inside the letter's transaction", async () => {
      batchModel.findById.mockReturnValue(
        q({ stateEligibilitySources: [{ formId: 22, exemptionId, exemptionKind: 'DISCRETIONARY_STATE' }] }),
      );
      exemptionAt(FORM_STATUS.UNDER_REVIEW_BY_MOHUA);

      await service.approve(String(batchId), 3, undefined, so, '1.2.3.4', 'jest');

      expect(exemptionService.approve).toHaveBeenCalledWith(String(exemptionId), 22, so, '1.2.3.4', 'jest', session);
      expect(session.commitTransaction).toHaveBeenCalled();
    });
  });
});
