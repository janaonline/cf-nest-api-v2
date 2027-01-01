import { isWithinXvifcCycle, isXvifcYearOpen } from './xvifc-cycle.constants';

describe('isWithinXvifcCycle', () => {
  it('accepts the first year of the 16th FC award period', () => {
    expect(isWithinXvifcCycle('2026-27')).toBe(true);
  });

  it('accepts the last year of the 16th FC award period', () => {
    expect(isWithinXvifcCycle('2030-31')).toBe(true);
  });

  it('accepts a year in the middle of the cycle', () => {
    expect(isWithinXvifcCycle('2028-29')).toBe(true);
  });

  it('rejects a 15th FC year that predates the cycle', () => {
    expect(isWithinXvifcCycle('2025-26')).toBe(false);
  });

  it('rejects a 14th FC year', () => {
    expect(isWithinXvifcCycle('2019-20')).toBe(false);
  });

  it('rejects a year after the cycle ends', () => {
    expect(isWithinXvifcCycle('2031-32')).toBe(false);
  });

  it('rejects, rather than throws, on an unrecognized label format', () => {
    expect(isWithinXvifcCycle('not-a-year')).toBe(false);
  });
});

describe('isXvifcYearOpen', () => {
  it('opens 2026-27 without the switch', () => {
    expect(isXvifcYearOpen({ year: '2026-27' })).toBe(true);
    expect(isXvifcYearOpen({ year: '2026-27', xvifcOpen: null })).toBe(true);
  });

  it('keeps every later year locked without the switch', () => {
    for (const year of ['2027-28', '2028-29', '2029-30', '2030-31']) {
      expect(isXvifcYearOpen({ year })).toBe(false);
    }
  });

  it('has no date rule: 2027-28 stays locked on 1 Jan 2027 and after 1 Apr 2027', () => {
    jest.useFakeTimers();
    try {
      for (const now of ['2027-01-01T00:00:00+05:30', '2027-04-01T00:00:00+05:30', '2031-01-01']) {
        jest.setSystemTime(new Date(now));
        expect(isXvifcYearOpen({ year: '2027-28' })).toBe(false);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('opens a later year once xvifcOpen is true', () => {
    expect(isXvifcYearOpen({ year: '2027-28', xvifcOpen: true })).toBe(true);
  });

  it('locks 2026-27 when xvifcOpen is false', () => {
    expect(isXvifcYearOpen({ year: '2026-27', xvifcOpen: false })).toBe(false);
  });

  it('locks, rather than throws, on an unrecognized label format', () => {
    expect(isXvifcYearOpen({ year: 'not-a-year' })).toBe(false);
  });
});
