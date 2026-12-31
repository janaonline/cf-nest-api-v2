import { ARCHIVE_AFTER_MONTHS } from './announcements.constants';

// All announcement dates are Indian calendar days (UTC+05:30, no DST), whatever the server's timezone.
const IST_OFFSET_MS = 330 * 60 * 1000;

/** The Indian calendar day of an instant, as YYYY-MM-DD. */
export function istDay(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant an Indian calendar day starts. */
export function startOfIstDay(day: string): Date {
  return new Date(`${day}T00:00:00+05:30`);
}

/** Whether a string is a real calendar day as YYYY-MM-DD ("2027-02-30" is not). */
export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Same day of the month `months` later, or that month's last day when it is shorter (30 Nov + 3 = 28 Feb). */
export function addMonths(day: string, months: number): string {
  const [year, month, dayOfMonth] = day.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(dayOfMonth, lastDay))).toISOString().slice(0, 10);
}

/** When an announcement stops showing: the day after its expiry date, or 3 months after publishing. */
export function announcementEndsAt(publishedAt: Date, expiryDate: string | null): Date {
  return startOfIstDay(expiryDate ? addDays(expiryDate, 1) : addMonths(istDay(publishedAt), ARCHIVE_AFTER_MONTHS));
}
