import { Role } from 'src/module/auth/enum/role.enum';
import type { AnnouncementRole } from 'src/schemas/announcement/announcement.schema';

/** Mirrored in the UI's features/announcements/announcements.models.ts. */
export const ANNOUNCEMENT_LIMITS = {
  titleMin: 8,
  titleMax: 120,
  messageWords: 250,
  /** Safety cap: words have no length limit of their own. */
  messageChars: 5000,
  fileBytes: 5 * 1024 * 1024,
} as const;

/**
 * Multer limits of the publish form: the `data` text field and one PDF. The longest valid `data` is about 32 KB
 * (5,000 message characters at up to 6 bytes each, the title and every State id), so 64 KB leaves room.
 */
export const PUBLISH_UPLOAD_LIMITS = {
  fileSize: ANNOUNCEMENT_LIMITS.fileBytes,
  files: 1,
  fields: 1,
  // One more than the two we take: busboy refuses the request on reaching this number, not on passing it.
  parts: 3,
  fieldSize: 64 * 1024,
} as const;

/** With no expiry date, an announcement is archived this many months after it is published. */
export const ARCHIVE_AFTER_MONTHS = 3;
/** How many the home page card shows. */
export const LATEST_COUNT = 5;
/** The "New" tag shows for this long after publishing. */
export const NEW_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** Which user roles each "Selected roles" choice reaches. */
export const AUDIENCE_USER_ROLES: Record<AnnouncementRole, readonly string[]> = {
  ULB: [Role.ULB, Role.ULB_EDITOR, Role.ULB_VIEWER],
  STATE: [Role.STATE, Role.XVIFC_STATE, Role.STATE_EDITOR, Role.STATE_VIEWER],
  PARTNER: [Role.PARTNER],
};

export const ANNOUNCEMENT_STATUSES = ['ACTIVE', 'EXPIRED', 'ARCHIVED', 'WITHDRAWN'] as const;
export type AnnouncementStatus = (typeof ANNOUNCEMENT_STATUSES)[number];

/** `code` of the 400 whose `data.errors` holds one message per form field. */
export const ANNOUNCEMENT_INVALID_FIELDS = 'ANNOUNCEMENT_INVALID_FIELDS';
export const ANNOUNCEMENT_WRITE_FORBIDDEN = 'Only a MoHUA Viewer can publish or withdraw announcements.';
