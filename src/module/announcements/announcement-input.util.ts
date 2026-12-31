import { isValidObjectId } from 'mongoose';
import {
  ANNOUNCEMENT_AUDIENCES,
  ANNOUNCEMENT_ROLES,
  type AnnouncementAudience,
  type AnnouncementRole,
} from 'src/schemas/announcement/announcement.schema';
import { istDay, isCalendarDay } from './announcement-dates.util';
import { ANNOUNCEMENT_LIMITS as L } from './announcements.constants';

export interface AnnouncementInput {
  title: string;
  message: string;
  audience: AnnouncementAudience;
  roles: AnnouncementRole[];
  /** State ids; the service still checks they exist. */
  states: string[];
  expiryDate: string | null;
}

export type AnnouncementField = 'title' | 'message' | 'audience' | 'roles' | 'states' | 'expiryDate' | 'file';
export type AnnouncementErrors = Partial<Record<AnnouncementField, string>>;

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Checks the form's JSON and returns the cleaned values with one message per wrong field. `expiryDate` must be
 * sent: a day, or null for "No expiry date" (so a client that forgets it does not publish without an end date).
 */
export function parseAnnouncementInput(
  raw: unknown,
  now: Date,
): { value: AnnouncementInput; errors: AnnouncementErrors } {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const errors: AnnouncementErrors = {};

  const title = text(body.title).replace(/\s+/g, ' ').trim();
  if (title.length < L.titleMin) errors.title = `Enter a title of at least ${L.titleMin} characters.`;
  else if (title.length > L.titleMax) errors.title = `The title can have up to ${L.titleMax} characters.`;

  const message = text(body.message).replace(/\r\n?/g, '\n').trim();
  if (!message) errors.message = 'Enter the message.';
  else if (countWords(message) > L.messageWords) errors.message = `The message can have up to ${L.messageWords} words.`;
  else if (message.length > L.messageChars) {
    errors.message = `The message can have up to ${L.messageChars} characters.`;
  }

  const audience = body.audience as AnnouncementAudience;
  if (!ANNOUNCEMENT_AUDIENCES.includes(audience)) errors.audience = 'Select an audience.';

  let roles: AnnouncementRole[] = [];
  if (audience === 'ROLES') {
    roles = [...new Set(list(body.roles))] as AnnouncementRole[];
    if (!roles.length) errors.roles = 'Select at least one role.';
    else if (!roles.every((r) => ANNOUNCEMENT_ROLES.includes(r))) errors.roles = 'Select roles from the list.';
  }

  let states: string[] = [];
  if (audience === 'STATES') {
    // Lower case first: the same id in another case is the same State.
    states = [...new Set(list(body.states).map((s) => (typeof s === 'string' ? s.toLowerCase() : s)))] as string[];
    if (!states.length) errors.states = 'Select at least one State.';
    else if (!states.every((s) => typeof s === 'string' && isValidObjectId(s))) {
      errors.states = 'Select States from the list.';
    }
  }

  let expiryDate: string | null = null;
  if (body.expiryDate !== null) {
    if (!isCalendarDay(body.expiryDate)) errors.expiryDate = 'Select an expiry date.';
    else if (body.expiryDate <= istDay(now)) errors.expiryDate = 'The expiry date must be after today.';
    else expiryDate = body.expiryDate;
  }

  return { value: { title, message, audience, roles, states, expiryDate }, errors };
}
