import { ConfigService } from '@nestjs/config';

export interface OtpConfig {
  /** Number of digits in the OTP (env: OTP_LENGTH, fallback OTP_DIGITS, default 6). */
  length: number;
  /** How long the OTP is valid in seconds (env: OTP_TTL_SECONDS, default 300). */
  ttlSeconds: number;
  /** Minimum gap between resend requests in seconds (env: OTP_RESEND_COOLDOWN_SECONDS, default 30). */
  resendCooldownSeconds: number;
  /** Max wrong-OTP attempts before a lockout (env: OTP_MAX_VERIFY_ATTEMPTS, default 5). */
  maxVerifyAttempts: number;
  /** Max times a new OTP can be sent within a single OTP window (env: OTP_MAX_RESEND_ATTEMPTS, default 3). */
  maxResendAttempts: number;
  /** How long the lockout lasts in seconds (env: OTP_LOCK_SECONDS, default 900). */
  lockSeconds: number;
  /** How long a passed `*-verify` OTP stays usable by a later form submit (env: OTP_VERIFIED_TTL_SECONDS, default 1800). */
  verifiedTtlSeconds: number;
  /** Most `*-verify` OTPs one caller IP can have sent to one contact in 24 hours (env: OTP_DAILY_CAP, default 10). */
  dailyCap: number;
  /**
   * Most `*-verify` OTPs one contact can receive in 24 hours from all callers together (env:
   * OTP_DAILY_CONTACT_CAP, default 30). Bounds flooding one inbox or number from many IPs; kept well
   * above dailyCap so a stranger must send this many OTPs to block that contact for a day.
   */
  dailyContactCap: number;
  isProduction: boolean;
}

export function getOtpConfig(config: ConfigService): OtpConfig {
  const n = (key: string, fallback: number): number => {
    const raw = config.get<string>(key);
    const parsed = parseInt(raw ?? '', 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  // Support legacy OTP_DIGITS env alongside new OTP_LENGTH
  const length = n('OTP_LENGTH', 0) || n('OTP_DIGITS', 4);

  return {
    length,
    ttlSeconds: n('OTP_TTL_SECONDS', 300),
    resendCooldownSeconds: n('OTP_RESEND_COOLDOWN_SECONDS', 30),
    maxVerifyAttempts: n('OTP_MAX_VERIFY_ATTEMPTS', 5),
    maxResendAttempts: n('OTP_MAX_RESEND_ATTEMPTS', 3),
    lockSeconds: n('OTP_LOCK_SECONDS', 900),
    verifiedTtlSeconds: n('OTP_VERIFIED_TTL_SECONDS', 1800),
    dailyCap: n('OTP_DAILY_CAP', 10),
    dailyContactCap: n('OTP_DAILY_CONTACT_CAP', 30),
    // OTP_FORCE_REAL_DELIVERY lets dev/staging opt into real random OTPs + actual SMS/email
    // dispatch (e.g. to test the MSG91 key) without flipping NODE_ENV, which also controls
    // unrelated things like cookie `secure` flags and log verbosity.
    isProduction:
      config.get<string>('NODE_ENV') === 'production' || config.get<string>('OTP_FORCE_REAL_DELIVERY') === 'true',
  };
}

/**
 * Generates a cryptographically secure numeric OTP.
 * In non-production environments the OTP is a deterministic string ('111111' etc.)
 * so that engineers can test without SMS/email delivery.
 */
export function generateOtp(length: number, isProduction: boolean): string {
  if (!isProduction) return '1'.repeat(length);
  const min = Math.pow(10, length - 1);
  const max = Math.pow(10, length) - 1;
  // crypto.randomInt is available in Node ≥ 14.10
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { randomInt } = require('crypto') as { randomInt: (min: number, max: number) => number };
  return randomInt(min, max + 1)
    .toString()
    .padStart(length, '0');
}
