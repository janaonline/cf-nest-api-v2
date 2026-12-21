import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { ClaimLetterBatch, type ClaimLetterBatchDocument } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import {
  ClaimLetterUlbLock,
  type ClaimLetterUlbLockDocument,
} from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';

const SUBMITTED_LETTER_STATUSES: ReadonlySet<number> = new Set([
  FORM_STATUS.UNDER_REVIEW_BY_SO,
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
]);

export interface ClaimLetterRef {
  installment: number;
  batchNumber: number;
  status: number;
}

export interface UlbClaimLocks {
  locked: boolean;
  /** A letter with the SO or later; null when only drafts hold the ULB. */
  submitted: ClaimLetterRef | null;
  draft: ClaimLetterRef | null;
}

/** How a caller names its blocked action, e.g. `{ cannot: "its SLB can't be returned", before: 'returning its SLB' }`. */
export interface ClaimLockWording {
  cannot: string;
  before: string;
}

/** One form's lock scope for `findMany`. */
export interface ClaimLockScope {
  stateId: Types.ObjectId;
  yearId: Types.ObjectId;
  ulbId: Types.ObjectId;
}

type LetterLean = { _id: Types.ObjectId; installment: number; batchNumber: number; currentFormStatus: number };
type LockLean = { state: Types.ObjectId; year: Types.ObjectId; ulbId: Types.ObjectId; claimLetter: Types.ObjectId };

const uniqueIds = (ids: Types.ObjectId[]): Types.ObjectId[] => [...new Map(ids.map((id) => [String(id), id])).values()];
const scopeKey = (state: Types.ObjectId, year: Types.ObjectId, ulb: Types.ObjectId): string =>
  `${String(state)}|${String(year)}|${String(ulb)}`;

/** A locked ULB's letters: a submitted one wins the message over a draft. */
function lockedBy(letters: LetterLean[]): UlbClaimLocks {
  const toRef = (l: LetterLean): ClaimLetterRef => ({
    installment: l.installment,
    batchNumber: l.batchNumber,
    status: l.currentFormStatus,
  });
  const submitted = letters.find((l) => SUBMITTED_LETTER_STATUSES.has(l.currentFormStatus));
  const draft = letters.find((l) => !SUBMITTED_LETTER_STATUSES.has(l.currentFormStatus));
  return { locked: true, submitted: submitted ? toRef(submitted) : null, draft: draft ? toRef(draft) : null };
}

/** A ULB's claim-letter locks. Callers that write run this after `touchClaimUndoGuard`, in the same session. */
@Injectable()
export class UlbClaimLockService {
  constructor(
    @InjectModel(ClaimLetterUlbLock.name) private readonly lockModel: Model<ClaimLetterUlbLockDocument>,
    @InjectModel(ClaimLetterBatch.name) private readonly batchModel: Model<ClaimLetterBatchDocument>,
  ) {}

  /** `yearId` null looks across years (a once-ever form); `stateId` null across States (a form with no State
   *  recorded). Two queries at most, never one per lock. */
  async find(
    stateId: Types.ObjectId | null,
    yearId: Types.ObjectId | null,
    ulbId: Types.ObjectId,
    session?: ClientSession,
  ): Promise<UlbClaimLocks> {
    const locks = await this.lockModel
      .find({ ulbId, ...(stateId && { state: stateId }), ...(yearId && { year: yearId }) }, { claimLetter: 1 })
      .session(session ?? null)
      .lean()
      .exec();
    if (!locks.length) return { locked: false, submitted: null, draft: null };

    const letters = await this.batchModel
      .find({ _id: { $in: locks.map((l) => l.claimLetter) } }, { installment: 1, batchNumber: 1, currentFormStatus: 1 })
      .session(session ?? null)
      .lean<LetterLean[]>()
      .exec();
    return lockedBy(letters);
  }

  /** `find` for many forms at once, each in its own State and year. Keyed by ULB id; unlocked ULBs are left out.
   *  Two queries for the whole set. */
  async findMany(scopes: ClaimLockScope[], session?: ClientSession): Promise<Map<string, UlbClaimLocks>> {
    const result = new Map<string, UlbClaimLocks>();
    if (!scopes.length) return result;
    const locks = await this.lockModel
      .find(
        {
          state: { $in: uniqueIds(scopes.map((s) => s.stateId)) },
          year: { $in: uniqueIds(scopes.map((s) => s.yearId)) },
          ulbId: { $in: scopes.map((s) => s.ulbId) },
        },
        { state: 1, year: 1, ulbId: 1, claimLetter: 1 },
      )
      .session(session ?? null)
      .lean<LockLean[]>()
      .exec();
    if (!locks.length) return result;

    const letters = await this.batchModel
      .find(
        { _id: { $in: uniqueIds(locks.map((l) => l.claimLetter)) } },
        { installment: 1, batchNumber: 1, currentFormStatus: 1 },
      )
      .session(session ?? null)
      .lean<LetterLean[]>()
      .exec();
    const letterById = new Map(letters.map((l) => [String(l._id), l]));
    // The $in filters cross-match, so keep only each form's own State + year.
    const own = new Set(scopes.map((s) => scopeKey(s.stateId, s.yearId, s.ulbId)));
    const lettersByUlb = new Map<string, LetterLean[]>();
    for (const lock of locks) {
      if (!own.has(scopeKey(lock.state, lock.year, lock.ulbId))) continue;
      const ulbLetters = lettersByUlb.get(String(lock.ulbId)) ?? [];
      const letter = letterById.get(String(lock.claimLetter));
      if (letter) ulbLetters.push(letter);
      lettersByUlb.set(String(lock.ulbId), ulbLetters);
    }
    for (const [ulbId, ulbLetters] of lettersByUlb) result.set(ulbId, lockedBy(ulbLetters));
    return result;
  }

  /** The years in which a ULB is held by a claim letter. */
  async lockYears(stateId: Types.ObjectId, ulbId: Types.ObjectId, session?: ClientSession): Promise<Types.ObjectId[]> {
    const years = await this.lockModel
      .distinct('year', { state: stateId, ulbId })
      .session(session ?? null)
      .exec();
    return years as Types.ObjectId[];
  }

  /** The letter holding each ULB in `yearId`, for a list page. Two queries for the whole page. */
  async letterByUlb(
    ulbIds: Types.ObjectId[],
    yearId: Types.ObjectId,
  ): Promise<Map<string, ClaimLetterRef & { id: string; stateId: string; submitted: boolean }>> {
    const result = new Map<string, ClaimLetterRef & { id: string; stateId: string; submitted: boolean }>();
    if (!ulbIds.length) return result;
    const locks = await this.lockModel
      .find({ ulbId: { $in: ulbIds }, year: yearId }, { ulbId: 1, claimLetter: 1 })
      .lean()
      .exec();
    if (!locks.length) return result;
    const letters = await this.batchModel
      .find(
        { _id: { $in: [...new Set(locks.map((l) => String(l.claimLetter)))].map((id) => new Types.ObjectId(id)) } },
        { installment: 1, batchNumber: 1, currentFormStatus: 1, state: 1 },
      )
      .lean()
      .exec();
    const letterById = new Map(letters.map((l) => [String(l._id), l]));
    for (const lock of locks) {
      const letter = letterById.get(String(lock.claimLetter));
      if (!letter) continue;
      const submitted = SUBMITTED_LETTER_STATUSES.has(letter.currentFormStatus);
      const current = result.get(String(lock.ulbId));
      // A submitted letter wins over a draft for the same ULB.
      if (current?.submitted && !submitted) continue;
      result.set(String(lock.ulbId), {
        id: String(letter._id),
        stateId: String(letter.state),
        installment: letter.installment,
        batchNumber: letter.batchNumber,
        status: letter.currentFormStatus,
        submitted,
      });
    }
    return result;
  }

  /** Null when nothing blocks. With `submittedOnly`, a draft lock does not block. */
  static blockReason(
    locks: UlbClaimLocks,
    wording: ClaimLockWording,
    options: { submittedOnly?: boolean; labelOf?: (status: number) => string } = {},
  ): string | null {
    if (!locks.locked) return null;
    const { submitted, draft } = locks;
    const { submittedOnly = false, labelOf = getFormStatusLabel } = options;
    if (submitted) {
      return (
        `This ULB is in a submitted claim letter (Installment ${submitted.installment}, Batch ${submitted.batchNumber}, ` +
        `${labelOf(submitted.status)}), so ${wording.cannot} while it is in that letter.`
      );
    }
    if (submittedOnly) return null;
    if (!draft) return `This ULB is in a claim letter, so ${wording.cannot} now.`;
    return (
      `This ULB is in a claim letter the State hasn't submitted yet (Installment ${draft.installment}, ` +
      `Batch ${draft.batchNumber}). Ask the State to remove it from the letter, or discard the letter, ` +
      `before ${wording.before}.`
    );
  }
}
