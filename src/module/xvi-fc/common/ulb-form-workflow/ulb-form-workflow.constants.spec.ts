import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import {
  decisionActor,
  getUlbAudienceStatusLabel,
  logActorFor,
  logStageFor,
  pmuReturnInfo,
  statusLabelFor,
  ulbFormStatusLabelFor,
} from './ulb-form-workflow.constants';

describe('ULB form workflow masking (S7)', () => {
  it('shows 14 and 15 to ULB/State users as MoHUA, other statuses unchanged', () => {
    expect(getUlbAudienceStatusLabel(FORM_STATUS.RETURNED_BY_PMU)).toBe('Returned by MoHUA');
    expect(getUlbAudienceStatusLabel(FORM_STATUS.UNDER_REVIEW_BY_SO)).toBe('Under Review by MoHUA');
    expect(getUlbAudienceStatusLabel(FORM_STATUS.APPROVED_BY_STATE)).toBe('Approved by State');
  });

  it.each([Scope.ULB, Scope.STATE])('hides a PMU log row from %s users', (scope) => {
    expect(logActorFor({ scope }, 'PMU', 'MOHUA_PMU')).toEqual({ actorStage: 'MOHUA', actorRole: null });
    expect(logActorFor({ scope }, 'STATE', 'STATE')).toEqual({ actorStage: 'STATE', actorRole: 'STATE' });
    expect(statusLabelFor({ scope }, FORM_STATUS.RETURNED_BY_PMU, 'Returned by PMU')).toBe('Returned by MoHUA');
  });

  it.each([Scope.PMU, Scope.MOHUA, Scope.ADMIN])('keeps the real actor for %s users', (scope) => {
    expect(logActorFor({ scope }, 'PMU', 'MOHUA_PMU')).toEqual({ actorStage: 'PMU', actorRole: 'MOHUA_PMU' });
    expect(statusLabelFor({ scope }, FORM_STATUS.RETURNED_BY_PMU, 'Returned by PMU')).toBe('Returned by PMU');
  });

  it('reads PMU, MoHUA and DoE decisions as MoHUA, anything else as the State', () => {
    expect(decisionActor({ decidedBy: { role: 'MOHUA_PMU' } })).toBe('MOHUA');
    expect(decisionActor({ decidedBy: { role: 'MoHUA' } })).toBe('MOHUA');
    expect(decisionActor({ decidedBy: { role: 'STATE' } })).toBe('STATE');
    expect(decisionActor({ decidedBy: null })).toBe('STATE');
  });

  it('goes by the stage a decision was made at, whatever the role', () => {
    expect(decisionActor({ stage: 'PMU', decidedBy: { role: 'ADMIN' } })).toBe('MOHUA');
    expect(decisionActor({ stage: 'STATE', decidedBy: { role: 'MOHUA_PMU' } })).toBe('STATE');
  });

  it('tells the ULB about a PMU return only while the form is at 14', () => {
    const decision = { note: 'Unsigned', decidedAt: new Date('2026-12-01'), docIds: ['balance-sheet'] };
    expect(pmuReturnInfo(FORM_STATUS.RETURNED_BY_PMU, decision)).toEqual({
      by: 'MOHUA',
      note: 'Unsigned',
      returnedAt: decision.decidedAt,
      docIds: ['balance-sheet'],
    });
    expect(pmuReturnInfo(FORM_STATUS.IN_PROGRESS, decision)).toBeNull();
    expect(pmuReturnInfo(FORM_STATUS.RETURNED_BY_PMU, null)).toBeNull();
  });

  it('words a status for the viewer: PMU stages for national viewers, MoHUA for ULB and State users', () => {
    expect(ulbFormStatusLabelFor({ scope: Scope.PMU }, FORM_STATUS.RETURNED_BY_PMU)).toBe('Returned by PMU');
    expect(ulbFormStatusLabelFor({ scope: Scope.ADMIN }, FORM_STATUS.UNDER_REVIEW_BY_SO)).toBe('Approved by PMU');
    expect(ulbFormStatusLabelFor({ scope: Scope.STATE }, FORM_STATUS.RETURNED_BY_PMU)).toBe('Returned by MoHUA');
    expect(ulbFormStatusLabelFor({ scope: Scope.ULB }, FORM_STATUS.UNDER_REVIEW_BY_SO)).toBe('Under Review by MoHUA');
  });

  it('reads 8 as "Pending PMU Review" only while the form is in PMU review', () => {
    expect(ulbFormStatusLabelFor({ scope: Scope.ADMIN }, FORM_STATUS.APPROVED_BY_STATE)).toBe('Pending PMU Review');
    expect(ulbFormStatusLabelFor({ scope: Scope.ADMIN }, FORM_STATUS.APPROVED_BY_STATE, false)).toBe(
      'Approved by State',
    );
    expect(ulbFormStatusLabelFor({ scope: Scope.PMU }, FORM_STATUS.RETURNED_BY_PMU, false)).toBe('Returned by PMU');
    expect(ulbFormStatusLabelFor({ scope: Scope.STATE }, FORM_STATUS.APPROVED_BY_STATE)).toBe('Approved by State');
  });

  it('shows a PMU log stage as MoHUA to ULB and State users only', () => {
    expect(logStageFor({ scope: Scope.ULB }, 'PMU')).toBe('MOHUA');
    expect(logStageFor({ scope: Scope.STATE }, 'PMU')).toBe('MOHUA');
    expect(logStageFor({ scope: Scope.MOHUA }, 'PMU')).toBe('PMU');
    expect(logStageFor({ scope: Scope.STATE }, 'ULB')).toBe('ULB');
  });
});
