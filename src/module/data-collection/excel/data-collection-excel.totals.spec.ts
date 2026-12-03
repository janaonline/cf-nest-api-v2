import type { LineItemLegendForValidation, Rule } from 'src/module/line-items-legends/types';
import { deriveLineItemTotals } from './data-collection-excel.totals';

const legend = (
  nmamCode: string,
  level: number,
  rules: Rule[] = [],
  isComputed = false,
): LineItemLegendForValidation => ({
  nmamCode,
  name: nmamCode,
  accountHead: 'INCOME',
  level,
  parentCode: null,
  rules,
  isComputed,
});
const sum = (...operands: string[]): Rule => ({ type: 'formula', operation: 'sum', operands });

const legends = [
  legend('110', 1, [sum('11001', '11002'), { type: 'comparison', operator: '>', value: 0 }]),
  legend('11001', 2, [sum('1100101', '1100102')]),
  legend('1100101', 3, [sum('110010101', '110010102')]),
  legend('110010101', 4),
  legend('110010102', 4),
  legend('1100102', 3),
  legend('11002', 2),
  legend('computed.totIncome', 1, [sum('110')], true),
];

describe('deriveLineItemTotals', () => {
  it('builds nested totals bottom-up from the typed amounts', () => {
    expect(deriveLineItemTotals({ '110010101': 10, '110010102': 5, '1100102': 1, '11002': 4 }, legends)).toEqual({
      '110010101': 10,
      '110010102': 5,
      '1100102': 1,
      '11002': 4,
      '1100101': 15,
      '11001': 16,
      '110': 20,
    });
  });

  it('leaves a total blank when none of its sub-items has a value (template: COUNT = 0 → blank)', () => {
    expect(deriveLineItemTotals({ '11002': 4 }, legends)).toEqual({ '11002': 4, '110': 4 });
  });

  it('keeps 0 as a real value', () => {
    expect(deriveLineItemTotals({ '11002': 0 }, legends)).toEqual({ '11002': 0, '110': 0 });
  });

  it('never overwrites a typed amount and skips computed legends', () => {
    const result = deriveLineItemTotals({ '110': 99, '11002': 4 }, legends);
    expect(result['110']).toBe(99);
    expect(result).not.toHaveProperty('computed.totIncome');
  });

  it('supports diff and linear formulas over the present operands', () => {
    const result = deriveLineItemTotals({ a: 10, b: 3, c: 2 }, [
      legend('d', 1, [{ type: 'formula', operation: 'diff', operands: ['a', 'b', 'x'] }]),
      legend('l', 1, [
        {
          type: 'formula',
          operation: 'linear',
          operands: [
            { code: 'a', sign: 1 },
            { code: 'c', sign: -1 },
          ],
        },
      ]),
    ]);
    expect(result).toEqual({ a: 10, b: 3, c: 2, d: 7, l: 8 });
  });
});
