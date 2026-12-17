import { FilterQuery, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { throwXviFcValidationError } from '../response/xvi-fc-response.util';
import {
  STATE_FORM_HISTORY_CURSOR_PATTERN,
  STATE_FORM_HISTORY_DEFAULT_PAGE_SIZE,
  STATE_FORM_HISTORY_MAX_PAGE_SIZE,
  type StateFormHistoryActorRole,
} from './state-form-history.constants';

/** Paging token for "entries older than this row". Time alone isn't unique (two changes can share a millisecond), so the row id breaks ties. */
export function encodeHistoryCursor(changedAt: Date, id: Types.ObjectId): string {
  return `${changedAt.toISOString()}_${id.toString()}`;
}

/** Returns `null` for anything that isn't a well-formed cursor (the DTO already rejects those; this is the service's own guard). */
export function decodeHistoryCursor(cursor: string): { changedAt: Date; id: Types.ObjectId } | null {
  if (!STATE_FORM_HISTORY_CURSOR_PATTERN.test(cursor)) return null;
  const [iso, id] = cursor.split('_');
  const changedAt = new Date(iso);
  if (Number.isNaN(changedAt.getTime())) return null;
  return { changedAt, id: new Types.ObjectId(id) };
}

/** The DTO already caps `limit`; clamp again so no other caller can exceed the ceiling either. */
export function historyPageSize(limit?: number): number {
  return Math.min(
    Math.max(Math.trunc(limit ?? STATE_FORM_HISTORY_DEFAULT_PAGE_SIZE), 1),
    STATE_FORM_HISTORY_MAX_PAGE_SIZE,
  );
}

/** Rows strictly older than the cursor's row: an earlier time, or the same time with a smaller id. */
export function olderThanCursor(cursor: string, dateField: string): FilterQuery<unknown> {
  const decoded = decodeHistoryCursor(cursor);
  if (!decoded) {
    throwXviFcValidationError({ cursor: [{ field: 'cursor', code: 'invalid', message: 'cursor is invalid.' }] });
  }
  return {
    $or: [{ [dateField]: { $lt: decoded.changedAt } }, { [dateField]: decoded.changedAt, _id: { $lt: decoded.id } }],
  };
}

/** Callers fetch one row more than the page: it tells whether another page exists without a count query. */
export function toHistoryPage<T extends { _id: Types.ObjectId }>(
  fetched: T[],
  pageSize: number,
  dateOf: (row: T) => Date,
): { rows: T[]; hasMore: boolean; nextCursor: string | null } {
  const hasMore = fetched.length > pageSize;
  const rows = hasMore ? fetched.slice(0, pageSize) : fetched;
  const last = rows[rows.length - 1];
  return { rows, hasMore, nextCursor: hasMore && last ? encodeHistoryCursor(dateOf(last), last._id) : null };
}

/** Statuses whose history entry carries a reviewer's / submitter's return reason worth showing. */
const RETURNED_STATUSES: ReadonlySet<number> = new Set([
  FORM_STATUS.RETURNED_BY_STATE,
  FORM_STATUS.RETURNED_BY_PMU,
  FORM_STATUS.RETURNED_BY_MOHUA,
  FORM_STATUS.RETURNED_BY_SO,
]);

export function isReturnedStatus(toStatus: number): boolean {
  return RETURNED_STATUSES.has(toStatus);
}

/**
 * A history entry's title: the step taken, not the queue it left the form in (8 is the State's approval, not
 * "Pending PMU Review"). Every return reads the same; the actor pill says who returned it.
 */
export function historyStepLabel(toStatus: number, seesPmu: boolean): string {
  if (isReturnedStatus(toStatus)) return 'Returned for Correction';
  if (toStatus === FORM_STATUS.APPROVED_BY_STATE) return 'Approved by State';
  if (toStatus === FORM_STATUS.UNDER_REVIEW_BY_SO) return seesPmu ? 'Approved by PMU' : 'Under Review by MoHUA';
  return getFormStatusLabel(toStatus);
}

/**
 * Who performed a transition, derived from the status change rather than the `action` enum (that enum
 * only lists State + PMU actions, and FC Unspent's history has no `action` at all).
 * `UNDER_REVIEW_BY_SO` is a PMU approval (the form was at `UNDER_REVIEW_BY_PMU`); `UNDER_REVIEW_BY_MOHUA` is the
 * SO's approval when it came from `UNDER_REVIEW_BY_SO`, a PMU approval when it came from `UNDER_REVIEW_BY_PMU`
 * (pre-SO data), and otherwise a State submission straight to MoHUA (pre-PMU data).
 */
export function deriveActorRole(fromStatus: number | undefined, toStatus: number): StateFormHistoryActorRole {
  // The row after an undo marker: only PMU undoes a State form.
  if (fromStatus === FORM_STATUS.UNDO) return 'PMU';
  switch (toStatus) {
    case FORM_STATUS.RETURNED_BY_PMU:
      return 'PMU';
    case FORM_STATUS.UNDER_REVIEW_BY_SO:
      return 'PMU';
    case FORM_STATUS.RETURNED_BY_SO:
      return 'SO';
    case FORM_STATUS.RETURNED_BY_MOHUA:
    case FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA:
      return 'MoHUA';
    case FORM_STATUS.UNDER_REVIEW_BY_MOHUA:
      if (fromStatus === FORM_STATUS.UNDER_REVIEW_BY_SO) return 'SO';
      return fromStatus === FORM_STATUS.UNDER_REVIEW_BY_PMU ? 'PMU' : 'State';
    default:
      return 'State';
  }
}
