export const DF_PMU_PAGINATION_DEFAULT_PAGE = 1;
export const DF_PMU_PAGINATION_DEFAULT_LIMIT = 20;
export const DF_PMU_PAGINATION_MAX_LIMIT = 25;

/** Columns PMU can sort the row list by (the DTO allowlist). */
export const DF_PMU_SORT_FIELDS = [
  'rowNumber',
  'censusCode',
  'ulbName',
  'installment1Amount',
  'installment2Amount',
  'totalGrantAllocation',
] as const;
export type DfPmuSortField = (typeof DF_PMU_SORT_FIELDS)[number];
