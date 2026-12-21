import {
  buildRejectedUlbsBody,
  CLAIM_LETTER_ULBS_REJECTED,
  refusedUlbsMessage,
} from './claim-letter-rejected-ulbs.helpers';

describe('refusedUlbsMessage', () => {
  it('lists every code up to five', () => {
    expect(refusedUlbsMessage(['802345'])).toBe("1 selected ULB can't be claimed in the current batch: 802345.");
    expect(refusedUlbsMessage(['a', 'b', 'c', 'd', 'e'])).toBe(
      "5 selected ULBs can't be claimed in the current batch: a, b, c, d, e.",
    );
  });

  it('names only the first five past that', () => {
    const codes = Array.from({ length: 300 }, (_, i) => `c${i + 1}`);
    expect(refusedUlbsMessage(codes)).toBe(
      "300 selected ULBs can't be claimed in the current batch, including c1, c2, c3, c4 and c5.",
    );
  });
});

describe('buildRejectedUlbsBody', () => {
  it('keys each refused row by its request path, grouping entries for the same row and field', () => {
    expect(
      buildRejectedUlbsBody('Refused.', [
        { index: 3, field: 'ulbId', code: 'INELIGIBLE', message: 'a' },
        { index: 0, field: 'claimedAmount', code: 'INVALID_CLAIMED_AMOUNT', message: 'b' },
        { index: 3, field: 'ulbId', code: 'IN_ANOTHER_CLAIM', message: 'c' },
      ]),
    ).toEqual({
      message: 'Refused.',
      code: CLAIM_LETTER_ULBS_REJECTED,
      errors: {
        'ulbSelections.3.ulbId': [
          { field: 'ulbId', code: 'INELIGIBLE', message: 'a' },
          { field: 'ulbId', code: 'IN_ANOTHER_CLAIM', message: 'c' },
        ],
        'ulbSelections.0.claimedAmount': [{ field: 'claimedAmount', code: 'INVALID_CLAIMED_AMOUNT', message: 'b' }],
      },
    });
  });
});
