import type { FilterQuery, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Permission, UserRole } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import {
  ANNOUNCEMENT_ROLES,
  type Announcement,
  type AnnouncementAudience,
} from 'src/schemas/announcement/announcement.schema';
import { AUDIENCE_USER_ROLES, type AnnouncementStatus } from './announcements.constants';

/**
 * Only a MoHUA user explicitly given the Viewer sub-role writes announcements. The permission alone is not
 * enough: ADMIN holds every permission, and a MoHUA account with no sub-role resolves to the viewer table.
 */
export function isAnnouncementWriter(user: AuthUser): boolean {
  return (
    user.role === (UserRole.MoHUA as string) &&
    user.xviFcSubrole === 'viewer' &&
    getEffectivePermissions(user).includes(Permission.WRITE_ANNOUNCEMENTS)
  );
}

/** MoHUA sees every announcement; everyone else only the active ones meant for them. */
export function seesAllAnnouncements(user: AuthUser): boolean {
  return user.role === (UserRole.MoHUA as string);
}

export function statusFilter(status: AnnouncementStatus, now: Date): FilterQuery<Announcement> {
  switch (status) {
    case 'ACTIVE':
      return { withdrawnAt: null, endsAt: { $gt: now } };
    case 'EXPIRED':
      return { withdrawnAt: null, endsAt: { $lte: now }, expiryDate: { $ne: null } };
    case 'ARCHIVED':
      return { withdrawnAt: null, endsAt: { $lte: now }, expiryDate: null };
    case 'WITHDRAWN':
      return { withdrawnAt: { $ne: null } };
  }
}

/** The one rule for who an announcement is meant for; the home card and the page both use it. */
export function audienceFilter(role: string, stateId: Types.ObjectId | null): FilterQuery<Announcement> {
  const or: FilterQuery<Announcement>[] = [{ audience: 'EVERYONE' satisfies AnnouncementAudience }];
  const choices = ANNOUNCEMENT_ROLES.filter((choice) => AUDIENCE_USER_ROLES[choice].includes(role));
  if (choices.length) or.push({ audience: 'ROLES', roles: { $in: choices } });
  if (stateId) or.push({ audience: 'STATES', states: stateId });
  return { $or: or };
}

export function announcementStatus(
  a: Pick<Announcement, 'withdrawnAt' | 'endsAt' | 'expiryDate'>,
  now: Date,
): AnnouncementStatus {
  if (a.withdrawnAt) return 'WITHDRAWN';
  if (a.endsAt > now) return 'ACTIVE';
  return a.expiryDate ? 'EXPIRED' : 'ARCHIVED';
}
