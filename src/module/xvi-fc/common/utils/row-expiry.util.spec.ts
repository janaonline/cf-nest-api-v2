import {
  addDuration,
  buildExpiryBeforeFilter,
  classifyRowExpiry,
  formatExpiryDay,
  isEndedTermBlocked,
  istDay,
  parseDurationToken,
  parseIsoCalendarDay,
  parseRowExpiryConfig,
  pickedCutoffDay,
  resolveExpiryWindow,
  resolveScreenExpiryWindow,
  toCalendarDay,
  validateRowExpiryConfig,
} from './row-expiry.util';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const policy = { appliesToValues: ['Constituted'] };

describe('row-expiry.util', () => {
  describe('parseDurationToken', () => {
    it.each([
      ['1d', { amount: 1, unit: 'd' }],
      ['2w', { amount: 2, unit: 'w' }],
      ['1m', { amount: 1, unit: 'm' }],
      [' 3y ', { amount: 3, unit: 'y' }],
    ])('reads %s', (token, expected) => expect(parseDurationToken(token)).toEqual(expected));

    it.each(['0d', '1h', 'w', '1.5m', '-1d', '12345d', 7, null])('rejects %p', (token) =>
      expect(parseDurationToken(token)).toBeNull(),
    );
  });

  describe('addDuration', () => {
    it('adds days and weeks', () => {
      expect(addDuration(day('2026-12-22'), { amount: 1, unit: 'w' })).toEqual(day('2026-12-29'));
      expect(addDuration(day('2026-12-31'), { amount: 1, unit: 'd' })).toEqual(day('2027-01-01'));
    });

    it('clamps months and years to the month end', () => {
      expect(addDuration(day('2027-01-31'), { amount: 1, unit: 'm' })).toEqual(day('2027-02-28'));
      expect(addDuration(day('2028-01-31'), { amount: 1, unit: 'm' })).toEqual(day('2028-02-29'));
      expect(addDuration(day('2028-02-29'), { amount: 1, unit: 'y' })).toEqual(day('2029-02-28'));
      expect(addDuration(day('2026-11-30'), { amount: 3, unit: 'm' })).toEqual(day('2027-02-28'));
    });
  });

  describe('istDay / toCalendarDay', () => {
    it('rolls to the next day after 18:30 UTC', () => {
      expect(istDay(new Date('2026-12-22T18:29:59.000Z'))).toEqual(day('2026-12-22'));
      expect(istDay(new Date('2026-12-22T18:30:00.000Z'))).toEqual(day('2026-12-23'));
    });

    it('reads UTC-midnight and IST-midnight writes as the picked day', () => {
      expect(toCalendarDay(new Date('2026-12-20T00:00:00.000Z'))).toEqual(day('2026-12-20'));
      expect(toCalendarDay(new Date('2026-12-19T18:30:00.000Z'))).toEqual(day('2026-12-20'));
      expect(toCalendarDay('2026-12-20')).toEqual(day('2026-12-20'));
      expect(toCalendarDay('2026-12-20T00:00:00.000Z')).toEqual(day('2026-12-20'));
    });

    it('returns null for blanks and junk', () => {
      expect(toCalendarDay(null)).toBeNull();
      expect(toCalendarDay('')).toBeNull();
      expect(toCalendarDay('not a date')).toBeNull();
      expect(toCalendarDay(new Date('x'))).toBeNull();
    });
  });

  describe('classifyRowExpiry', () => {
    const window = { today: day('2026-12-22'), cutoff: day('2026-12-29') };

    it('keeps the end day itself valid', () => {
      expect(classifyRowExpiry('Constituted', day('2026-12-22'), policy, window)).toEqual({
        state: 'FLAGGED',
        expiresOn: '2026-12-22',
        daysLeft: 0,
      });
    });

    it('marks ended, flagged and ok', () => {
      expect(classifyRowExpiry('Constituted', day('2026-12-20'), policy, window)).toMatchObject({
        state: 'ENDED',
        daysLeft: -2,
      });
      expect(classifyRowExpiry('Constituted', day('2026-12-28'), policy, window).state).toBe('FLAGGED');
      expect(classifyRowExpiry('Constituted', day('2026-12-29'), policy, window).state).toBe('OK');
    });

    it('treats a missing end date as ended', () => {
      expect(classifyRowExpiry('Constituted', null, policy, window)).toEqual({
        state: 'ENDED',
        expiresOn: null,
        daysLeft: null,
      });
    });

    it('skips statuses it does not check', () => {
      expect(classifyRowExpiry('6th Schedule', day('2020-01-01'), policy, window).state).toBe('NA');
      expect(classifyRowExpiry('Not Constituted', null, policy, window).state).toBe('NA');
    });

    it('stops checking a row once its workflow status is in skipRowStatuses', () => {
      const skipping = { ...policy, skipRowStatuses: [5, 7] };
      expect(classifyRowExpiry('Constituted', day('2026-12-20'), skipping, window, 5).state).toBe('NA');
      expect(classifyRowExpiry('Constituted', null, skipping, window, 7).state).toBe('NA');
      expect(classifyRowExpiry('Constituted', day('2026-12-20'), skipping, window, 15).state).toBe('ENDED');
      expect(classifyRowExpiry('Constituted', day('2026-12-20'), skipping, window).state).toBe('ENDED');
      expect(
        classifyRowExpiry('Constituted', day('2026-12-20'), { ...policy, skipRowStatuses: [] }, window, 5).state,
      ).toBe('ENDED');
    });
  });

  describe('resolveExpiryWindow', () => {
    it('adds flagWithin to the IST day', () => {
      const window = resolveExpiryWindow({ flagWithin: '1m' }, { asOf: new Date('2026-12-22T20:00:00.000Z') });
      expect(window).toEqual({ today: day('2026-12-23'), cutoff: day('2027-01-23') });
    });

    it('uses a picked cutoff over flagWithin', () => {
      const window = resolveExpiryWindow({ flagWithin: '1w' }, { asOf: day('2026-12-22'), cutoff: day('2027-03-31') });
      expect(window.cutoff).toEqual(day('2027-03-31'));
    });

    it('defaults to one week without a policy', () => {
      expect(resolveExpiryWindow(null, { asOf: day('2026-12-22') }).cutoff).toEqual(day('2026-12-29'));
    });
  });

  describe('a picked cutoff day', () => {
    it.each(['2026-99-99', '2027-13-01', '2027-02-30', '2026-02-29', '2026-1-05', 'tomorrow', ''])(
      'refuses %p, which is not a real calendar day',
      (text) => {
        expect(parseIsoCalendarDay(text)).toBeNull();
      },
    );

    it('reads a real day, leap day included', () => {
      expect(parseIsoCalendarDay('2027-02-28')).toEqual(day('2027-02-28'));
      expect(parseIsoCalendarDay('2028-02-29')).toEqual(day('2028-02-29'));
    });

    it('raises a day before today to today, and keeps today or later', () => {
      const today = day('2026-12-29');
      expect(pickedCutoffDay('2026-12-01', today)).toEqual(today);
      expect(pickedCutoffDay(' 2026-12-29 ', today)).toEqual(today);
      expect(pickedCutoffDay('2027-01-22', today)).toEqual(day('2027-01-22'));
      expect(pickedCutoffDay('2027-02-30', today)).toBeNull();
    });

    it('on a screen, a past pick shows and uses today, so ended terms stay counted', () => {
      const { window, view } = resolveScreenExpiryWindow(null, '2020-01-01');
      expect(window.cutoff).toEqual(window.today);
      expect(view.cutoff).toBe(view.today);
    });

    it('on a screen, a later pick is kept and an unreadable one falls back to the default', () => {
      expect(resolveScreenExpiryWindow(null, '2099-01-01').view.cutoff).toBe('2099-01-01');
      const fallback = resolveScreenExpiryWindow(null, '2027-02-30').view;
      expect(fallback.cutoff).toBe(fallback.defaultCutoff);
    });
  });

  describe('config', () => {
    const valid = {
      dateField: 'dateOfExpiry',
      appliesToValues: ['Constituted'],
      excludeEnded: true,
      flagWithin: '1w',
      filterWindows: ['1w', '1m'],
    };

    it('accepts a valid block or none', () => {
      expect(validateRowExpiryConfig(valid)).toEqual([]);
      expect(validateRowExpiryConfig(undefined)).toEqual([]);
    });

    it('reports each bad part', () => {
      const errors = validateRowExpiryConfig({
        dateField: '$where',
        appliesToValues: [],
        excludeEnded: 'yes',
        flagWithin: '5 minutes',
        filterWindows: ['1w', '2h'],
      });
      expect(errors).toHaveLength(5);
      expect(validateRowExpiryConfig('1w')).toEqual(['rowExpiry must be an object']);
    });

    it('parses leniently with fallbacks', () => {
      const warn = jest.fn();
      const parsed = parseRowExpiryConfig({ ...valid, flagWithin: '1h', filterWindows: ['x'] }, warn);
      expect(parsed).toEqual({
        dateField: 'dateOfExpiry',
        appliesToValues: ['Constituted'],
        excludeEnded: true,
        flagWithin: '1w',
        filterWindows: ['1w', '1m', '3m', '6m', '1y'],
        skipRowStatuses: [5, 7],
      });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('reads skipRowStatuses: default 5 and 7, a list of its own, or none', () => {
      const warn = jest.fn();
      expect(parseRowExpiryConfig(valid)?.skipRowStatuses).toEqual([5, 7]);
      expect(parseRowExpiryConfig({ ...valid, skipRowStatuses: [7, 7, 5, 15] })?.skipRowStatuses).toEqual([7, 5, 15]);
      expect(parseRowExpiryConfig({ ...valid, skipRowStatuses: [] })?.skipRowStatuses).toEqual([]);
      expect(parseRowExpiryConfig({ ...valid, skipRowStatuses: '5' }, warn)?.skipRowStatuses).toEqual([5, 7]);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('validates skipRowStatuses as a list of status numbers', () => {
      expect(validateRowExpiryConfig({ ...valid, skipRowStatuses: [] })).toEqual([]);
      expect(validateRowExpiryConfig({ ...valid, skipRowStatuses: [5, 7] })).toEqual([]);
      expect(validateRowExpiryConfig({ ...valid, skipRowStatuses: [5, '7'] })).toHaveLength(1);
      expect(validateRowExpiryConfig({ ...valid, skipRowStatuses: [1.5] })).toHaveLength(1);
      expect(validateRowExpiryConfig({ ...valid, skipRowStatuses: 5 })).toHaveLength(1);
    });

    it('blocks claims only when excludeEnded is true', () => {
      expect(parseRowExpiryConfig({ dateField: 'd', appliesToValues: ['C'] })?.excludeEnded).toBe(false);
    });

    it('ignores an unusable block', () => {
      expect(parseRowExpiryConfig(undefined)).toBeNull();
      expect(parseRowExpiryConfig({ dateField: 'd' })).toBeNull();
      expect(parseRowExpiryConfig([])).toBeNull();
    });
  });

  it('formats a day for messages', () => {
    expect(formatExpiryDay('2026-12-20')).toBe('20 Dec 2026');
    expect(formatExpiryDay(null)).toBeNull();
  });

  it('builds a filter for checked rows ending before a day', () => {
    const filter = buildExpiryBeforeFilter(
      { dateField: 'dateOfExpiry', appliesToValues: ['Constituted'] },
      'electedBodyStatus',
      day('2026-12-29'),
    );
    expect(filter).toEqual({
      electedBodyStatus: { $in: ['Constituted'] },
      $or: [
        { dateOfExpiry: { $lt: new Date('2026-12-28T18:30:00.000Z') } },
        { dateOfExpiry: null },
        { dateOfExpiry: '' },
      ],
    });
  });

  it('leaves rows at a skipped workflow status out of the filter', () => {
    const term = { dateField: 'dateOfExpiry', appliesToValues: ['Constituted'], skipRowStatuses: [5, 7] };
    expect(buildExpiryBeforeFilter(term, 'electedBodyStatus', day('2026-12-29'))).toMatchObject({
      rowStatus: { $nin: [5, 7] },
    });
    expect(buildExpiryBeforeFilter(term, 'electedBodyStatus', day('2026-12-29'), 'status')).toMatchObject({
      status: { $nin: [5, 7] },
    });
    expect(
      buildExpiryBeforeFilter({ ...term, skipRowStatuses: [] }, 'electedBodyStatus', day('2026-12-29')),
    ).not.toHaveProperty('rowStatus');
  });

  it('does not block an ended term on a row past SO approval', () => {
    const blocking = parseRowExpiryConfig({
      dateField: 'dateOfExpiry',
      appliesToValues: ['Constituted'],
      excludeEnded: true,
    });
    const ended = day('2026-01-01');
    expect(isEndedTermBlocked(blocking, 'Constituted', ended, undefined, 15)).toBe(true);
    expect(isEndedTermBlocked(blocking, 'Constituted', ended, undefined, 5)).toBe(false);
  });
});
