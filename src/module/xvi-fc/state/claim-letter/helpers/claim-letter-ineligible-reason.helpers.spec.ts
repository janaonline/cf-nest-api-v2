import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import type { ClaimLetterFailedCriterion } from '../services/eligibility/claim-letter-eligibility.service';
import {
  inAnotherLetterReason,
  ULB_CRITERIA_NOT_MET_REASON,
  ULB_INACTIVE_REASON,
  ULB_NO_ALLOCATION_REASON,
  ulbIneligibleReason,
} from './claim-letter-ineligible-reason.helpers';

const criterion = (label: string, status: number | null): ClaimLetterFailedCriterion => ({
  type: label,
  label,
  shortLabel: label,
  status,
});

describe('ulbIneligibleReason', () => {
  const base = { active: true, hasAllocation: true, failedCriteria: [] as ClaimLetterFailedCriterion[] };

  it('puts an inactive ULB first, then no allocation', () => {
    expect(ulbIneligibleReason({ ...base, active: false, hasAllocation: false })).toBe(ULB_INACTIVE_REASON);
    expect(ulbIneligibleReason({ ...base, hasAllocation: false, failedCriteria: [criterion('SLB', null)] })).toBe(
      ULB_NO_ALLOCATION_REASON,
    );
  });

  it('names each failing form; a form PMU or the SO returned reads "returned for correction"', () => {
    expect(
      ulbIneligibleReason({
        ...base,
        failedCriteria: [
          criterion('SLB', FORM_STATUS.IN_PROGRESS),
          criterion('Audited Accounts', FORM_STATUS.APPROVED_BY_STATE),
          criterion('DUR', FORM_STATUS.RETURNED_BY_PMU),
          criterion('PFMS', FORM_STATUS.RETURNED_BY_SO),
        ],
      }),
    ).toBe(
      'SLB eligibility criteria not met; Audited Accounts under review by MoHUA; DUR, PFMS returned for correction.',
    );
  });

  it('says when an elected body term has ended, before other causes', () => {
    const ended = { ...criterion('Elected Body Constitution', null), termEnded: { endedOn: '2026-12-20' } };
    expect(ulbIneligibleReason({ ...base, failedCriteria: [ended] })).toBe(
      'Elected body term ended on 20 Dec 2026, update the election details.',
    );
    expect(ulbIneligibleReason({ ...base, failedCriteria: [criterion('SLB', FORM_STATUS.IN_PROGRESS), ended] })).toBe(
      'Elected body term ended on 20 Dec 2026, update the election details; SLB eligibility criteria not met.',
    );
    expect(
      ulbIneligibleReason({ ...base, failedCriteria: [{ ...ended, termEnded: { endedOn: null } }] }),
    ).toBe('Elected body term end date is missing, update the election details.');
  });

  it('falls back to a plain sentence when no failing form is known', () => {
    expect(ulbIneligibleReason(base)).toBe(ULB_CRITERIA_NOT_MET_REASON);
  });
});

describe('inAnotherLetterReason', () => {
  it("names the letter, with -R<n> after a return, and the State list's status", () => {
    expect(inAnotherLetterReason({ batchNumber: 2, resubmissionNumber: 0, statusLabel: 'In Progress' })).toBe(
      'Already in Claim Letter 2 (In Progress).',
    );
    expect(inAnotherLetterReason({ batchNumber: 1, resubmissionNumber: 1, statusLabel: 'Under Review by SO' })).toBe(
      'Already in Claim Letter 1-R1 (Under Review by SO).',
    );
  });

  it('stays generic when the letter could not be read', () => {
    expect(inAnotherLetterReason({ batchNumber: null, resubmissionNumber: 0, statusLabel: null })).toBe(
      'Already in another claim letter.',
    );
  });
});
