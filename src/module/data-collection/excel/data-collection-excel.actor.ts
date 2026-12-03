import { ForbiddenException } from '@nestjs/common';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Role } from 'src/module/auth/enum/role.enum';
import type { DataCollectionActor } from '../types/data-collection.types';

/**
 * Maps a logged-in portal user to the data-collection actor used for authorization:
 * ULB users act for their own ULB; STATE users for any active ULB in their state.
 */
export function buildPortalActor(user: AuthUser): DataCollectionActor {
  const userId = String(user._id);
  const stateId = user.state ? String(user.state) : '';
  if (user.role === Role.ULB.valueOf() && user.ulb) {
    return { actorType: 'ULB', ulbId: String(user.ulb), stateId, userId };
  }
  if (user.role === Role.STATE.valueOf() && stateId) {
    return { actorType: 'STATE', stateId, userId };
  }
  throw new ForbiddenException('Only ULB and State users can upload financial data.');
}
