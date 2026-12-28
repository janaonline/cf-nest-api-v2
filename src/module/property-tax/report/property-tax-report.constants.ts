import { Role } from '../../auth/enum/role.enum';

/** Financial years the report covers when no year is selected (one column per year). */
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
 * Only MoHUA and State users get the Property Tax report (the "Report" page and its Excel download):
 * a ULB can read its own figures on the Data Hub dashboard.
 */
export const PROPERTY_TAX_REPORT_ROLES: Role[] = [Role.MoHUA, Role.STATE, Role.XVIFC_STATE];

/** Roles whose report is limited to their own state, whatever the dashboard filters say. */
export const STATE_SCOPED_REPORT_ROLES: readonly string[] = [Role.STATE, Role.XVIFC_STATE];

/**
 * The only states whose State users get the report (MoHUA sees every report state). Matched on `states.name`,
 * ignoring case and spacing. Keep in step with the frontend's `DALGO_ENABLED_STATES`, which hides the menu item.
 */
export const REPORT_STATE_USER_STATES: readonly string[] = ['Andhra Pradesh', 'Telangana', 'Kerala'];

/**
 * Which `states` rows the report covers: states only (no union territories), except Delhi, which is kept.
 * TEST STATE is a QA fixture and never shown. Matched on `states.code` (and the name, for TEST STATE).
 */
export const REPORT_UT_CODES_KEPT: readonly string[] = ['DL'];
export const REPORT_EXCLUDED_STATE_CODES: readonly string[] = ['TSS'];
export const REPORT_EXCLUDED_STATE_NAMES: readonly string[] = ['test state'];

/** Shorter names shown in the report (page, filters and Excel) instead of `states.name`. */
export const REPORT_STATE_DISPLAY_NAMES: Readonly<Record<string, string>> = { DL: 'GNCT of Delhi' };

export const RUPEES_PER_CRORE = 1_00_00_000;
export const LAKHS_PER_CRORE = 100;

/** Shown in the Property Tax cell when no source has a value. */
export const NOT_AVAILABLE = 'N/A';
export const NOT_AVAILABLE_NOTE = 'N/A: No Data Available';

/** The report page shows this many ULBs of a state at a time (more load on request). */
export const DEFAULT_ULB_PAGE_SIZE = 25;
export const MAX_ULB_PAGE_SIZE = 200;
