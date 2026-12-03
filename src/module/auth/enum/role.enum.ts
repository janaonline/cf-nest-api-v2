/* eslint-disable prettier/prettier */
export enum Role {
  ADMIN = 'ADMIN',
  MoHUA = 'MoHUA',
  PARTNER = 'PARTNER',
  STATE = 'STATE',
  ULB = 'ULB',
  USER = 'USER',
  XVIFC_STATE = 'XVIFC_STATE',
  STATE_DASHBOARD = 'STATE_DASHBOARD',
  AFS_ADMIN = 'AFS_ADMIN',
  XVIFC = 'XVIFC',
  PMU = 'PMU',
  /** PMU Review feature (xvi-fc module) — reviews state-level forms before MoHUA. */
  MOHUA_PMU = 'MOHUA_PMU',
  /** Department of Expenditure (xvi-fc module) — a read-only copy of the MoHUA dashboard. */
  XVIFC_DOE = 'XVIFC_DOE',
  AAINA = 'AAINA',
  /**
   * Community of Practitioners (web/cop-registration): a CA, consultant or expert who registered on the
   * public form. Starts at status PENDING until MoHUA reviews it; has no sign-in rights yet.
   */
  PRACTITIONER = 'PRACTITIONER',
  ULB_EDITOR = 'ULB-EDITOR',
  ULB_VIEWER = 'ULB-VIEWER',
  STATE_EDITOR = 'STATE-EDITOR',
  STATE_VIEWER = 'STATE-VIEWER',
}

/**
 * Roles an admin may give a user through the generic user CRUD (create-user / admin-update-user).
 * PRACTITIONER is left out: only web/cop-registration creates one (with its OTP-verified contacts and
 * practitionerProfile), and MoHUA's review decides its status.
 */
export const ADMIN_ASSIGNABLE_ROLES: Role[] = Object.values(Role).filter((r) => r !== Role.PRACTITIONER);

type UserRole =
  | Role.ADMIN
  | Role.MoHUA
  | Role.PARTNER
  | Role.STATE
  | Role.ULB
  | Role.USER
  | Role.XVIFC_STATE
  | Role.STATE_DASHBOARD
  | Role.AFS_ADMIN
  | Role.XVIFC;

export interface User {
  _id: string;
  email: string;
  role: UserRole;
  ulb: string;
  state: string;
}
