import type { LineItemLegendForValidation, Rule } from 'src/module/line-items-legends/types';

type FormulaRule = Extract<Rule, { type: 'formula' }>;

/**
 * Builds the full line-item set for one upload row: the typed amounts plus every parent total
 * the template calculates itself (Auto columns), derived from the rule book's formula rules.
 *
 * Mirrors the template formula `IF(COUNT(children)=0, "", SUM(children))`: a parent gets a value
 * only when at least one of its operands has one, and only operands with values take part.
 * Codes typed by the user (Input) are never overwritten — validation then checks them.
 * Legends are processed deepest level first so nested totals (level 4 → 3 → 2 → 1) resolve
 * in one pass. Computed legends (computed.*) are left to the validation pipeline.
 */
export function deriveLineItemTotals(
  inputs: Readonly<Record<string, number>>,
  legends: readonly LineItemLegendForValidation[],
): Record<string, number> {
  const values: Record<string, number> = { ...inputs };
  const parents = legends
    .filter((legend) => !legend.isComputed && !(legend.nmamCode in inputs))
    .map((legend) => ({ legend, formula: legend.rules.find((rule): rule is FormulaRule => rule.type === 'formula') }))
    .filter((entry): entry is { legend: LineItemLegendForValidation; formula: FormulaRule } => !!entry.formula)
    .sort((a, b) => b.legend.level - a.legend.level);

  for (const { legend, formula } of parents) {
    const total = applyFormula(formula, values);
    if (total !== null) values[legend.nmamCode] = total;
  }
  return values;
}

/** Applies a formula over operands that have values; null when none do. */
function applyFormula(rule: FormulaRule, values: Readonly<Record<string, number>>): number | null {
  if (rule.operation === 'linear') {
    const present = rule.operands.filter((operand) => operand.code in values);
    if (!present.length) return null;
    return present.reduce((sum, operand) => sum + values[operand.code] * operand.sign, 0);
  }

  const present = rule.operands.filter((code) => code in values).map((code) => values[code]);
  if (!present.length) return null;
  if (rule.operation === 'diff') return present[0] - present.slice(1).reduce((sum, value) => sum + value, 0);
  return present.reduce((sum, value) => sum + value, 0);
}
