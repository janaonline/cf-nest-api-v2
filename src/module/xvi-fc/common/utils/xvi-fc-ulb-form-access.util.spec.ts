import { ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { AccessLevel, Permission, Scope, UserRole } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { assertCanViewUlbForm } from './xvi-fc-ulb-form-access.util';

const form = { ulb: new Types.ObjectId(), state: new Types.ObjectId() };
const other = new Types.ObjectId();

const user = (role: string, scope: Scope, extra: Partial<AuthUser> = {}): AuthUser => ({
  _id: 'u1',
  role,
  scope,
  accessLevel: AccessLevel.VIEWER,
  xviFcSubrole: 'viewer',
  ...extra,
});
const deny = (permission: Permission) => ({ permissionOverrides: { deny: [permission] } }) as Partial<AuthUser>;

describe('assertCanViewUlbForm', () => {
  it('lets admins and every PMU, MoHUA and DoE subrole read any ULB form', () => {
    for (const u of [
      user(UserRole.ADMIN, Scope.ADMIN),
      user(UserRole.PMU, Scope.PMU),
      user(UserRole.MoHUA, Scope.MOHUA),
      user(UserRole.DOE, Scope.DOE),
    ]) {
      expect(() => assertCanViewUlbForm(u, form)).not.toThrow();
    }
  });

  it('lets a ULB read only its own forms', () => {
    expect(() => assertCanViewUlbForm(user(UserRole.ULB, Scope.ULB, { ulb: form.ulb.toString() }), form)).not.toThrow();
    expect(() => assertCanViewUlbForm(user(UserRole.ULB, Scope.ULB, { ulb: other }), form)).toThrow(ForbiddenException);
    expect(() => assertCanViewUlbForm(user(UserRole.ULB, Scope.ULB), form)).toThrow(ForbiddenException);
  });

  it("lets a State reviewer read its own State's ULBs only, and not a State viewer", () => {
    const reviewer = (state: Types.ObjectId) => user(UserRole.STATE, Scope.STATE, { state, xviFcSubrole: 'reviewer' });
    expect(() => assertCanViewUlbForm(reviewer(form.state), form)).not.toThrow();
    expect(() => assertCanViewUlbForm(reviewer(other), form)).toThrow(/your own state/);
    expect(() => assertCanViewUlbForm(user(UserRole.STATE, Scope.STATE, { state: form.state }), form)).toThrow(
      /permission/,
    );
  });

  it('needs the review permission of each role', () => {
    const cases: AuthUser[] = [
      user(UserRole.STATE, Scope.STATE, {
        state: form.state,
        xviFcSubrole: 'admin',
        ...deny(Permission.REVIEW_ULB_SUBMISSIONS),
      }),
      user(UserRole.MoHUA, Scope.MOHUA, deny(Permission.REVIEW_STATE_SUBMISSIONS_PMU)),
      user(UserRole.PMU, Scope.PMU, deny(Permission.REVIEW_STATE_SUBMISSIONS_PMU)),
      user(UserRole.DOE, Scope.DOE, deny(Permission.REVIEW_STATE_SUBMISSIONS_PMU)),
    ];
    for (const u of cases) expect(() => assertCanViewUlbForm(u, form)).toThrow(ForbiddenException);
  });

  it('refuses users with no xvi-fc scope', () => {
    expect(() => assertCanViewUlbForm(user('USER', null as unknown as Scope), form)).toThrow(ForbiddenException);
  });
});
