import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { Types } from 'mongoose';
import {
  decodeHistoryCursor,
  deriveActorRole,
  encodeHistoryCursor,
  historyPageSize,
  historyStepLabel,
  isReturnedStatus,
  olderThanCursor,
  toHistoryPage,
} from './state-form-history.util';

describe('state-form-history.util', () => {
  describe('history cursor', () => {
    it('round-trips a time + row id', () => {
      const id = new Types.ObjectId();
      const at = new Date('2026-09-16T05:35:00.123Z');
      const decoded = decodeHistoryCursor(encodeHistoryCursor(at, id));
      expect(decoded?.changedAt.toISOString()).toBe(at.toISOString());
      expect(decoded?.id.equals(id)).toBe(true);
    });

    it('rejects malformed cursors', () => {
      expect(decodeHistoryCursor('nope')).toBeNull();
      expect(decodeHistoryCursor('2026-09-16T05:35:00Z_xyz')).toBeNull();
      expect(decodeHistoryCursor('2026-13-45T99:99:99Z_' + new Types.ObjectId().toString())).toBeNull();
    });
  });

  describe('deriveActorRole', () => {
    it('attributes PMU returns to PMU', () => {
      expect(deriveActorRole(FORM_STATUS.UNDER_REVIEW_BY_PMU, FORM_STATUS.RETURNED_BY_PMU)).toBe('PMU');
    });

    it('attributes MoHUA statuses to MoHUA', () => {
      expect(deriveActorRole(FORM_STATUS.UNDER_REVIEW_BY_MOHUA, FORM_STATUS.RETURNED_BY_MOHUA)).toBe('MoHUA');
      expect(deriveActorRole(FORM_STATUS.UNDER_REVIEW_BY_MOHUA, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA)).toBe(
        'MoHUA',
      );
    });

    it('treats UNDER_REVIEW_BY_MOHUA as a PMU approval only when it came from PMU review', () => {
      expect(deriveActorRole(FORM_STATUS.UNDER_REVIEW_BY_PMU, FORM_STATUS.UNDER_REVIEW_BY_MOHUA)).toBe('PMU');
      expect(deriveActorRole(FORM_STATUS.IN_PROGRESS, FORM_STATUS.UNDER_REVIEW_BY_MOHUA)).toBe('State');
    });

    it('attributes the SO stage: 15 is a PMU approval, 5 from 15 and a return to 16 are the SO', () => {
      expect(deriveActorRole(FORM_STATUS.UNDER_REVIEW_BY_PMU, FORM_STATUS.UNDER_REVIEW_BY_SO)).toBe('PMU');
      expect(deriveActorRole(FORM_STATUS.UNDER_REVIEW_BY_SO, FORM_STATUS.UNDER_REVIEW_BY_MOHUA)).toBe('SO');
      expect(deriveActorRole(FORM_STATUS.UNDER_REVIEW_BY_SO, FORM_STATUS.RETURNED_BY_SO)).toBe('SO');
      expect(isReturnedStatus(FORM_STATUS.RETURNED_BY_SO)).toBe(true);
    });

    it("attributes the row after an undo marker to PMU, State forms' only undo", () => {
      expect(deriveActorRole(FORM_STATUS.UNDO, FORM_STATUS.UNDER_REVIEW_BY_PMU)).toBe('PMU');
    });

    it('defaults to State for drafts and submissions', () => {
      expect(deriveActorRole(undefined, FORM_STATUS.IN_PROGRESS)).toBe('State');
      expect(deriveActorRole(FORM_STATUS.IN_PROGRESS, FORM_STATUS.UNDER_REVIEW_BY_PMU)).toBe('State');
    });
  });

  describe('historyStepLabel', () => {
    it('titles every return the same, whoever returned it', () => {
      for (const status of [
        FORM_STATUS.RETURNED_BY_STATE,
        FORM_STATUS.RETURNED_BY_PMU,
        FORM_STATUS.RETURNED_BY_MOHUA,
        FORM_STATUS.RETURNED_BY_SO,
      ]) {
        expect(historyStepLabel(status, true)).toBe('Returned for Correction');
        expect(historyStepLabel(status, false)).toBe('Returned for Correction');
      }
    });

    it("reads 8 as the State's approval for every reader", () => {
      expect(historyStepLabel(FORM_STATUS.APPROVED_BY_STATE, true)).toBe('Approved by State');
      expect(historyStepLabel(FORM_STATUS.APPROVED_BY_STATE, false)).toBe('Approved by State');
    });

    it("reads 15 as PMU's approval only for readers who see PMU", () => {
      expect(historyStepLabel(FORM_STATUS.UNDER_REVIEW_BY_SO, true)).toBe('Approved by PMU');
      expect(historyStepLabel(FORM_STATUS.UNDER_REVIEW_BY_SO, false)).toBe('Under Review by MoHUA');
    });

    it('falls back to the status label', () => {
      expect(historyStepLabel(FORM_STATUS.UNDER_REVIEW_BY_STATE, true)).toBe('Under Review by State');
      expect(historyStepLabel(FORM_STATUS.UNDER_REVIEW_BY_PMU, true)).toBe('Under Review by PMU');
    });
  });

  it('isReturnedStatus flags only the three "returned" statuses', () => {
    expect(isReturnedStatus(FORM_STATUS.RETURNED_BY_PMU)).toBe(true);
    expect(isReturnedStatus(FORM_STATUS.RETURNED_BY_MOHUA)).toBe(true);
    expect(isReturnedStatus(FORM_STATUS.RETURNED_BY_STATE)).toBe(true);
    expect(isReturnedStatus(FORM_STATUS.UNDER_REVIEW_BY_PMU)).toBe(false);
  });

  describe('paging helpers', () => {
    it('defaults the page to 20 and keeps it within 1..50', () => {
      expect(historyPageSize()).toBe(20);
      expect(historyPageSize(0)).toBe(1);
      expect(historyPageSize(7.9)).toBe(7);
      expect(historyPageSize(10_000)).toBe(50);
    });

    it('filters strictly older than the cursor row on the given date field', () => {
      const id = new Types.ObjectId();
      const at = new Date('2026-09-02T00:00:00.000Z');
      expect(olderThanCursor(encodeHistoryCursor(at, id), 'createdAt')).toEqual({
        $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: id } }],
      });
      expect(() => olderThanCursor('garbage', 'createdAt')).toThrow();
    });

    it('drops the extra row and points the cursor at the last row kept', () => {
      const rows = [1, 2, 3].map((d) => ({ _id: new Types.ObjectId(), at: new Date(`2026-09-0${4 - d}T00:00:00Z`) }));
      const more = toHistoryPage(rows, 2, (r) => r.at);
      expect(more.rows).toEqual(rows.slice(0, 2));
      expect(more).toMatchObject({ hasMore: true, nextCursor: encodeHistoryCursor(rows[1].at, rows[1]._id) });
      expect(toHistoryPage(rows, 3, (r) => r.at)).toMatchObject({ rows, hasMore: false, nextCursor: null });
    });
  });
});
