import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Role } from 'src/module/auth/enum/role.enum';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { isNationalDashboardScope } from '../utils/xvi-fc-scope.util';

/** 409 when a status-pinned write matched nothing: someone else moved the form first. */
export const ULB_FORM_CHANGED_MESSAGE = 'This form changed while you were working. Please reload and try again.';

/** ULB and State users never see PMU or the SO (D4): their wording for a ULB form's status. */
const ULB_AUDIENCE_LABELS: Readonly<Partial<Record<number, string>>> = {
  [FORM_STATUS.RETURNED_BY_PMU]: 'Returned by MoHUA',
  [FORM_STATUS.UNDER_REVIEW_BY_SO]: 'Under Review by MoHUA',
};

export function getUlbAudienceStatusLabel(status: number): string {
  return ULB_AUDIENCE_LABELS[status] ?? getFormStatusLabel(status);
}

/** PMU, MoHUA and DoE wording for a ULB form in PMU review (15 is PMU's approval, not the SO's). */
const NATIONAL_LABELS: Readonly<Partial<Record<number, string>>> = {
  [FORM_STATUS.APPROVED_BY_STATE]: 'Pending PMU Review',
  [FORM_STATUS.UNDER_REVIEW_BY_SO]: 'Approved by PMU',
  [FORM_STATUS.RETURNED_BY_PMU]: 'Returned by PMU',
};

/** `inPmuReview`: the form's gate needs PMU; before that (or after a rollback) 8 is still "Approved by State". */
export function getNationalUlbStatusLabel(status: number, inPmuReview = true): string {
  if (status === FORM_STATUS.APPROVED_BY_STATE && !inPmuReview) return getFormStatusLabel(status);
  return NATIONAL_LABELS[status] ?? getFormStatusLabel(status);
}

const MOHUA_SIDE_ROLES: ReadonlySet<string> = new Set([Role.MOHUA_PMU, Role.MoHUA, Role.XVIFC_DOE]);

/** Who a decision reads as for ULB/State users: PMU and the SO both show as MoHUA. The stage it was made at wins;
 *  the decider's role is the fallback for decisions written before stages were recorded. */
export function decisionActor(decision: {
  stage?: string | null;
  decidedBy?: { role?: string | null } | null;
}): 'STATE' | 'MOHUA' {
  if (decision.stage) return decision.stage === 'STATE' ? 'STATE' : 'MOHUA';
  const role = decision.decidedBy?.role;
  return role && MOHUA_SIDE_ROLES.has(role) ? 'MOHUA' : 'STATE';
}

/** PMU, MoHUA, DoE and admin readers see who decided; ULB and State readers don't see PMU (D4). */
export function seesPmu(user: Pick<AuthUser, 'scope'>): boolean {
  return user.scope === Scope.ADMIN || isNationalDashboardScope(user);
}

/** A ULB form status as `user` may read it: PMU's stages for national viewers, MoHUA wording for ULB and State users. */
export function ulbFormStatusLabelFor(user: Pick<AuthUser, 'scope'>, status: number, inPmuReview = true): string {
  return seesPmu(user) ? getNationalUlbStatusLabel(status, inPmuReview) : getUlbAudienceStatusLabel(status);
}

/** One ULB-form log row's stage as `user` may see it: ULB and State users read PMU as MoHUA. */
export function logStageFor<S extends string>(user: Pick<AuthUser, 'scope'>, actorStage: S): S | 'MOHUA' {
  return seesPmu(user) || actorStage !== 'PMU' ? actorStage : 'MOHUA';
}

/** One ULB-form log row's actor as `user` may see it: a PMU actor shown as MoHUA loses its role. */
export function logActorFor<S extends string>(
  user: Pick<AuthUser, 'scope'>,
  actorStage: S,
  role: string,
): { actorStage: S | 'MOHUA'; actorRole: string | null } {
  const stage = logStageFor(user, actorStage);
  return { actorStage: stage, actorRole: stage === actorStage ? role : null };
}

/** A stored status label as `user` may see it (Bank/DUR logs keep the real one). */
export function statusLabelFor(user: Pick<AuthUser, 'scope'>, status: number, stored: string): string {
  return seesPmu(user) ? stored : getUlbAudienceStatusLabel(status);
}

export interface UlbFormReturnInfo {
  by: 'MOHUA';
  note: string | null;
  returnedAt: Date | null;
  /** Documents re-opened for upload (Annual Accounts); empty for whole-form returns. */
  docIds: string[];
}

/** What a ULB/State user is told about a PMU return, only while the form is still at 14. */
export function pmuReturnInfo(
  status: number,
  pmuDecision: { note?: string | null; decidedAt?: Date | null; docIds?: string[] } | null | undefined,
): UlbFormReturnInfo | null {
  if (status !== FORM_STATUS.RETURNED_BY_PMU || !pmuDecision) return null;
  return {
    by: 'MOHUA',
    note: pmuDecision.note ?? null,
    returnedAt: pmuDecision.decidedAt ?? null,
    docIds: pmuDecision.docIds ?? [],
  };
}

export const BULK_CHUNK_SIZE = 200;
