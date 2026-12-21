import { ForbiddenException } from '@nestjs/common';
import type { Types } from 'mongoose';
import { toObjectIdString } from 'src/common/utils/objectid.util';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import { isNationalDashboardScope } from './xvi-fc-scope.util';
import { hasStateAccess } from './xvi-fc-state-access.util';

/** Who may read one ULB form, e.g. its status history: the ULB itself, its State's reviewers, national viewers. */
export function assertCanViewUlbForm(user: AuthUser, form: { ulb: Types.ObjectId; state: Types.ObjectId }): void {
  if (user.scope === Scope.ADMIN) return;
  const perms = getEffectivePermissions(user);

  if (user.scope === Scope.ULB) {
    if (toObjectIdString(user.ulb) === form.ulb.toString()) return;
    throw new ForbiddenException('You can only view your own ULB forms.');
  }
  if (user.scope === Scope.STATE) {
    if (!perms.includes(Permission.REVIEW_ULB_SUBMISSIONS)) {
      throw new ForbiddenException('You do not have permission to review ULB submissions.');
    }
    if (hasStateAccess(user, form.state.toString())) return;
    throw new ForbiddenException('You can only view ULB forms within your own state.');
  }
  // MoHUA, DoE and PMU: the read permission every national subrole holds, as for the State forms' history.
  if (isNationalDashboardScope(user) && perms.includes(Permission.REVIEW_STATE_SUBMISSIONS_PMU)) return;
  throw new ForbiddenException('Access denied.');
}
