export const EULB_PMU_PAGINATION_DEFAULT_PAGE = 1;
export const EULB_PMU_PAGINATION_DEFAULT_LIMIT = 20;
export const EULB_PMU_PAGINATION_MAX_LIMIT = 25;

/** Columns PMU can sort the row list by (the DTO allowlist). */
export const EULB_PMU_SORT_FIELDS = [
  'ulbName',
  'censusCode',
  'electedBodyStatus',
  'dateOfConstitution',
  'dateOfExpiry',
  'rowStatus',
] as const;
export type EulbPmuSortField = (typeof EULB_PMU_SORT_FIELDS)[number];
