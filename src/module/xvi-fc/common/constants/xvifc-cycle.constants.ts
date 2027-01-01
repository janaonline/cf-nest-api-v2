import { parseStartCalendarYear } from '../utils/design-year-label.util';

/**
 * Fixed 16th Finance Commission award period (2026-27 to 2030-31).
 * Scopes the shared Year collection to the 16th FC cycle, independent of Year.isActive.
 * Changes only if the officially defined award period is revised.
 */
export const XVIFC_CYCLE_START_YEAR = 2026;
export const XVIFC_CYCLE_END_YEAR = 2030; // starting calendar year of the last cycle year, "2030-31"

/** True when a design-year label's starting calendar year falls within the 16th FC award period. */
export function isWithinXvifcCycle(yearLabel: string): boolean {
  try {
    const startCalendarYear = parseStartCalendarYear(yearLabel);
    return startCalendarYear >= XVIFC_CYCLE_START_YEAR && startCalendarYear <= XVIFC_CYCLE_END_YEAR;
  } catch {
    // An unrecognized label format can't belong to this cycle - exclude it rather than fail the
    // whole listing over one malformed Year document.
    return false;
  }
}

/**
 * True when the year picker may offer this year. No date rule: the Year record's `xvifcOpen` switch decides
 * (true = open, false = locked). Without the switch only the first cycle year (2026-27) is open, so a later
 * year stays locked until someone sets `xvifcOpen: true` on it.
 */
export function isXvifcYearOpen(year: { year: string; xvifcOpen?: boolean | null }): boolean {
  if (typeof year.xvifcOpen === 'boolean') return year.xvifcOpen;
  try {
    return parseStartCalendarYear(year.year) === XVIFC_CYCLE_START_YEAR;
  } catch {
    return false;
  }
}
