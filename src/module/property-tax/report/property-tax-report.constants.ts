import { Role } from '../../auth/enum/role.enum';

/** Financial years the report covers when the dashboard's Year filter is empty (one row per city per year). */
export const PROPERTY_TAX_REPORT_YEARS = [
  '2017-18',
  '2018-19',
  '2019-20',
  '2020-21',
  '2021-22',
  '2022-23',
  '2023-24',
  '2024-25',
  '2025-26',
  '2026-27',
] as const;

/**
 * Only MoHUA and State users download the report: a ULB can read its own figures on the dashboard,
 * and the State/MoHUA reports are the ones too large to read there.
 */
export const PROPERTY_TAX_REPORT_ROLES: Role[] = [Role.MoHUA, Role.STATE, Role.XVIFC_STATE];

/** Roles whose report is limited to their own state, whatever the dashboard filters say. */
export const STATE_SCOPED_REPORT_ROLES: readonly string[] = [Role.STATE, Role.XVIFC_STATE];

export const RUPEES_PER_CRORE = 1_00_00_000;
export const LAKHS_PER_CRORE = 100;

/** Shown in the Property Tax cell when no source has a value. */
export const NOT_AVAILABLE = 'N/A';
export const NOT_AVAILABLE_NOTE = '*N/A: No Data Available';

/** Dalgo's Superset, which hosts the Real-Time Municipal Finance dashboard. Override with DALGO_SUPERSET_URL. */
export const DEFAULT_DALGO_SUPERSET_URL = 'https://janaagraha.dalgo.org';

/**
 * Dataset columns behind the dashboard's State / City / Year native filters (the Property Tax tab
 * uses these three). Filters are read by column, not by filter id, so a re-created filter keeps working.
 */
export const DALGO_FILTER_COLUMNS = {
  state: 'state',
  city: 'ulb',
  year: 'year',
} as const;
