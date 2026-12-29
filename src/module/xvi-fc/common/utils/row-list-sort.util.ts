import type { CollationOptions } from 'mongodb';

/** Letters sort A-Z whatever their case, digit runs by value (census codes); equality matches are unchanged. */
export const ROW_LIST_COLLATION: CollationOptions = { locale: 'en', numericOrdering: true };

/**
 * Sort for a paginated row list. `rowNumber` breaks ties, so rows sharing a value (often every row's status) keep
 * one order across pages instead of repeating or going missing. `sortBy` must already be allowlisted by the DTO.
 */
export function buildRowListSort(sortBy?: string, sortDir?: 'asc' | 'desc'): Record<string, 1 | -1> {
  const dir = sortDir === 'desc' ? -1 : 1;
  // No column means row number, in the direction asked (FC Unspent offers no "row number" column to pick).
  return !sortBy || sortBy === 'rowNumber' ? { rowNumber: dir } : { [sortBy]: dir, rowNumber: 1 };
}
