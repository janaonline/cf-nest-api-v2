import { Types } from 'mongoose';
import {
  buildProfileLinkToken,
  newProfileLinkNonce,
  parseProfileLinkToken,
  PROFILE_LINK_TOKEN_REGEX,
} from './cop-profile-link.util';

describe('profile link token', () => {
  const secret = 'secret';
  const userId = new Types.ObjectId().toHexString();
  const nonce = newProfileLinkNonce();

  it('makes a 32-character hex nonce, different each time', () => {
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(newProfileLinkNonce()).not.toBe(nonce);
  });

  it('round-trips: the token names the user and the nonce', () => {
    const token = buildProfileLinkToken(secret, userId, nonce);
    expect(token).toMatch(PROFILE_LINK_TOKEN_REGEX);
    expect(parseProfileLinkToken(secret, token)).toEqual({ userId, nonce });
  });

  it('refuses a token signed with another secret', () => {
    expect(parseProfileLinkToken(secret, buildProfileLinkToken('other', userId, nonce))).toBeNull();
  });

  it('refuses a token whose user or nonce was changed', () => {
    const [, n, mac] = buildProfileLinkToken(secret, userId, nonce).split('.');
    const otherUser = new Types.ObjectId().toHexString();
    expect(parseProfileLinkToken(secret, `${otherUser}.${n}.${mac}`)).toBeNull();
    expect(parseProfileLinkToken(secret, `${userId}.${newProfileLinkNonce()}.${mac}`)).toBeNull();
  });

  it.each(['', 'abc', `${'a'.repeat(24)}.${'b'.repeat(32)}`, `${'A'.repeat(24)}.${'b'.repeat(32)}.${'c'.repeat(64)}`])(
    'refuses a malformed token %p',
    (token) => {
      expect(parseProfileLinkToken(secret, token)).toBeNull();
    },
  );
});
