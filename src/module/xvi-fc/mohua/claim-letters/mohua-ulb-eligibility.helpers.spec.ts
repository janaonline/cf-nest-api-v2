import type { ClaimLetterCriterionDetail } from 'src/module/xvi-fc/state/claim-letter/services/eligibility/claim-letter-eligibility.service';
import type { RowEligibilityEvidence } from 'src/module/xvi-fc/common/types/claim-eligibility.type';
import { buildLiveConditionCell } from './mohua-ulb-eligibility.helpers';

const ULB = 'ulb-1';

function electedBody(evidence: Partial<RowEligibilityEvidence>, bucket = 'ELIGIBLE'): ClaimLetterCriterionDetail {
  return {
    formId: 23,
    type: 'ELECTED_BODY',
    label: 'Elected Bodies',
    letterColumnLabel: 'Elected Body',
    displayOrder: null,
    formJsonId: 'form-json-23',
    ruleVersion: 2,
    ownerLevel: 'STATE',
    evaluationLevel: 'FORM_AND_ROW',
    acceptedFormStatuses: [],
    buckets: new Map([[ULB, bucket as never]]),
    rowEvidence: new Map([
      [
        ULB,
        {
          bucket: bucket as never,
          rowDocumentId: 'row-1',
          rowStatusAtEvaluation: 15 as never,
          datasetVersion: 1,
          rowValue: 'Constituted',
          rowAccepted: true,
          exemptionId: null,
          exemptionStatus: null,
          exemptionKind: null,
          ...evidence,
        },
      ],
    ]),
    formEvidence: new Map(),
    discretionaryExemptions: new Map(),
  };
}

describe('buildLiveConditionCell: Elected Body term', () => {
  it('shows a stable "Expired" for an ended term, the day on hover', () => {
    const cell = buildLiveConditionCell(
      electedBody({ expiry: { state: 'ENDED', expiresOn: '2026-12-20', daysLeft: -2 } }, 'INELIGIBLE'),
      ULB,
      0,
    );
    expect(cell).toEqual({
      text: 'Expired',
      amount: null,
      flag: 'ENDED',
      detail: 'Elected body term ended on 20 Dec 2026',
    });
  });

  it('says when a missing end date is the reason', () => {
    const cell = buildLiveConditionCell(
      electedBody({ expiry: { state: 'ENDED', expiresOn: null, daysLeft: null } }, 'INELIGIBLE'),
      ULB,
      0,
    );
    expect(cell).toMatchObject({ text: 'Expired', flag: 'ENDED', detail: 'Elected body term end date missing' });
  });

  it('keeps "Constituted" for a term ending soon, with how long is left', () => {
    expect(
      buildLiveConditionCell(
        electedBody({ expiry: { state: 'FLAGGED', expiresOn: '2026-12-26', daysLeft: 4 } }),
        ULB,
        0,
      ),
    ).toEqual({
      text: 'Constituted',
      amount: null,
      flag: 'FLAGGED',
      detail: 'Elected body term ends in 4 days (26 Dec 2026)',
    });
    expect(
      buildLiveConditionCell(
        electedBody({ expiry: { state: 'FLAGGED', expiresOn: '2026-12-22', daysLeft: 0 } }),
        ULB,
        0,
      ).detail,
    ).toBe('Elected body term ends today (22 Dec 2026)');
  });

  it('flags nothing for a row still under review, an exempted ULB or a term well ahead', () => {
    const ended = { state: 'ENDED' as const, expiresOn: '2026-12-20', daysLeft: -2 };
    expect(buildLiveConditionCell(electedBody({ expiry: ended, rowAccepted: false }), ULB, 0)).toMatchObject({
      text: 'Constituted (pending review)',
      flag: null,
    });
    expect(buildLiveConditionCell(electedBody({ expiry: ended }, 'EXEMPTED'), ULB, 0).flag).toBeNull();
    expect(
      buildLiveConditionCell(electedBody({ expiry: { state: 'OK', expiresOn: '2031-11-22', daysLeft: 1796 } }), ULB, 0),
    ).toEqual({ text: 'Constituted', amount: null, flag: null, detail: null });
  });
});
