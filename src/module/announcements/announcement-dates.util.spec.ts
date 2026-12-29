import { addDays, addMonths, announcementEndsAt, isCalendarDay, istDay } from './announcement-dates.util';

const ist = (s: string) => new Date(`${s}+05:30`);

describe('announcement dates (Indian calendar days)', () => {
  it('reads the day in India, not in UTC', () => {
    expect(istDay(ist('2026-12-01T00:00:00'))).toBe('2026-12-01');
    expect(istDay(ist('2026-11-30T23:59:59'))).toBe('2026-11-30');
  });

  it('archives an announcement with no expiry date 3 months after publishing', () => {
    expect(announcementEndsAt(ist('2026-12-01T10:00:00'), null)).toEqual(ist('2027-03-01T00:00:00'));
    // Late in the evening it is still 1 December in India.
    expect(announcementEndsAt(ist('2026-12-01T23:30:00'), null)).toEqual(ist('2027-03-01T00:00:00'));
  });

  it('uses the last day of a shorter month', () => {
    expect(addMonths('2026-11-30', 3)).toBe('2027-02-28');
    expect(addMonths('2027-11-30', 3)).toBe('2028-02-29');
    expect(addMonths('2026-10-31', 3)).toBe('2027-01-31');
  });

  it('keeps an announcement through its expiry date and ends it the day after', () => {
    expect(announcementEndsAt(ist('2026-12-01T10:00:00'), '2026-12-31')).toEqual(ist('2027-01-01T00:00:00'));
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });

  it('accepts only real calendar days', () => {
    expect(isCalendarDay('2027-01-04')).toBe(true);
    for (const bad of ['2027-02-30', '2027-1-4', '04-01-2027', '', null, undefined, 20270104]) {
      expect(isCalendarDay(bad)).toBe(false);
    }
  });
});
