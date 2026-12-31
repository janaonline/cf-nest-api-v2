import { countWords, parseAnnouncementInput } from './announcement-input.util';

const NOW = new Date('2026-12-29T12:00:00+05:30');
const STATE = '5dcf9d7216a06aed41c748dd';
const valid = {
  title: 'Upload window is open',
  message: 'Upload your accounts.',
  audience: 'EVERYONE',
  expiryDate: '2027-01-28',
};
const errorsOf = (change: Record<string, unknown>) => parseAnnouncementInput({ ...valid, ...change }, NOW).errors;

describe('parseAnnouncementInput', () => {
  it('accepts a valid form and trims the text', () => {
    const { value, errors } = parseAnnouncementInput({ ...valid, title: '  Upload   window \n open ' }, NOW);
    expect(errors).toEqual({});
    expect(value).toMatchObject({ title: 'Upload window open', roles: [], states: [], expiryDate: '2027-01-28' });
  });

  it('checks the title length: 8 to 120 characters', () => {
    expect(errorsOf({ title: 'a'.repeat(7) }).title).toBeDefined();
    expect(errorsOf({ title: 'a'.repeat(8) }).title).toBeUndefined();
    expect(errorsOf({ title: 'a'.repeat(120) }).title).toBeUndefined();
    expect(errorsOf({ title: 'a'.repeat(121) }).title).toBeDefined();
  });

  it('checks the message: required, up to 250 words', () => {
    expect(errorsOf({ message: '  \n ' }).message).toBeDefined();
    expect(errorsOf({ message: Array(250).fill('word').join(' ') }).message).toBeUndefined();
    expect(errorsOf({ message: Array(251).fill('word').join('\n') }).message).toContain('250 words');
    expect(errorsOf({ message: 'x'.repeat(5001) }).message).toBeDefined();
    expect(countWords(' one  two\nthree ')).toBe(3);
  });

  it('needs at least one listed role or State for those audiences', () => {
    expect(errorsOf({ audience: 'SOME' }).audience).toBeDefined();
    expect(errorsOf({ audience: 'ROLES' }).roles).toBeDefined();
    expect(errorsOf({ audience: 'ROLES', roles: ['MoHUA'] }).roles).toBeDefined();
    expect(errorsOf({ audience: 'ROLES', roles: ['ULB', 'PARTNER'] })).toEqual({});
    expect(errorsOf({ audience: 'STATES', states: [] }).states).toBeDefined();
    expect(errorsOf({ audience: 'STATES', states: [{ $ne: null }] }).states).toBeDefined();
    expect(errorsOf({ audience: 'STATES', states: [STATE] })).toEqual({});
  });

  it('drops roles and States that do not belong to the audience, and repeats', () => {
    expect(parseAnnouncementInput({ ...valid, roles: ['ULB'], states: [STATE] }, NOW).value).toMatchObject({
      roles: [],
      states: [],
    });
    const { value } = parseAnnouncementInput({ ...valid, audience: 'STATES', states: [STATE, STATE] }, NOW);
    expect(value.states).toEqual([STATE]);
  });

  it('treats the same State id in another case as a repeat', () => {
    const { value, errors } = parseAnnouncementInput(
      { ...valid, audience: 'STATES', states: [STATE, STATE.toUpperCase()] },
      NOW,
    );
    expect(value.states).toEqual([STATE]);
    expect(errors).toEqual({});
    expect(errorsOf({ audience: 'STATES', states: [STATE, 'not-an-id'] }).states).toBeDefined();
  });

  it('needs an expiry after today, or an explicit null', () => {
    expect(errorsOf({ expiryDate: '2026-12-28' }).expiryDate).toBeDefined();
    expect(errorsOf({ expiryDate: '2026-12-29' }).expiryDate).toBeDefined();
    expect(errorsOf({ expiryDate: '2026-12-30' }).expiryDate).toBeUndefined();
    expect(errorsOf({ expiryDate: undefined }).expiryDate).toBeDefined();
    expect(errorsOf({ expiryDate: null }).expiryDate).toBeUndefined();
  });

  it('does not throw on a body that is not an object', () => {
    for (const raw of [null, 'x', 3, []]) expect(parseAnnouncementInput(raw, NOW).errors.title).toBeDefined();
  });
});
