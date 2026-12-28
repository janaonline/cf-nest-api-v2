import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * The emailed "Complete your profile" link token: `<userId>.<nonce>.<signature>`, all hex.
 *
 * Only the nonce is stored (users.practitionerProfile.profileLinkNonce); the signature is an HMAC of
 * `<userId>.<nonce>` with a server secret. So the server can rebuild the same link later (the one-hour job
 * emails it without ever having stored it), a database read alone cannot produce a working link, and a new
 * nonce invalidates every earlier link at once.
 */
export const PROFILE_LINK_TOKEN_REGEX = /^[0-9a-f]{24}\.[0-9a-f]{32}\.[0-9a-f]{64}$/;

export function newProfileLinkNonce(): string {
  return randomBytes(16).toString('hex');
}

function sign(secret: string, userId: string, nonce: string): string {
  return createHmac('sha256', `${secret}:cop-profile-link`).update(`${userId}.${nonce}`).digest('hex');
}

export function buildProfileLinkToken(secret: string, userId: string, nonce: string): string {
  return `${userId}.${nonce}.${sign(secret, userId, nonce)}`;
}

/** Splits a token whose signature is valid; null for anything malformed or forged. Does not check the DB. */
export function parseProfileLinkToken(secret: string, token: string): { userId: string; nonce: string } | null {
  if (!PROFILE_LINK_TOKEN_REGEX.test(token)) return null;
  const [userId, nonce, signature] = token.split('.');
  const expected = Buffer.from(sign(secret, userId, nonce), 'hex');
  const given = Buffer.from(signature, 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return { userId, nonce };
}
