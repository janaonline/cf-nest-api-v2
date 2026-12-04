export interface OtpState {
  hashedOtp: string;
  purpose: string;
  identifier: string;
  createdAt: string; // ISO string
  expiresAt: string; // ISO string — used to recalculate remaining TTL on update
  resendCount: number;
  verifyAttempts: number;
}

/**
 * Normalises the raw identifier so Redis keys are stable regardless of case.
 * Emails are lowercased; census/SB codes are left as-is since they're case-sensitive
 * on the DB side.
 */
export function normalizeIdentifier(raw: string): string {
  const s = raw.trim();
  return s.includes('@') ? s.toLowerCase() : s;
}

// ─── Key builders ────────────────────────────────────────────────────────────

/** Primary OTP state: hashed OTP + attempt counters. TTL = OTP_TTL_SECONDS. */
export function otpStateKey(purpose: string, identifier: string): string {
  return `otp:state:${purpose}:${identifier}`;
}

/** Resend cooldown gate. TTL = OTP_RESEND_COOLDOWN_SECONDS. */
export function otpCooldownKey(purpose: string, identifier: string): string {
  return `otp:cooldown:${purpose}:${identifier}`;
}

/**
 * Temporary lockout after exhausting verify attempts.
 * TTL = OTP_LOCK_SECONDS.
 */
export function otpLockKey(purpose: string, identifier: string): string {
  return `otp:lock:${purpose}:${identifier}`;
}

/**
 * Proof that a contact (mobile or email) passed a `*-verify` OTP, for a form submitted later (e.g.
 * web/cop-registration). Its value is a random one-time token returned only to whoever passed the OTP;
 * the form's submit must present that token and claims (deletes) the key atomically, so the server never
 * trusts the browser's "Verified" state and nobody else can use the pass. TTL = OTP_VERIFIED_TTL_SECONDS.
 */
export function otpVerifiedKey(purpose: string, identifier: string): string {
  return `otp:verified:${purpose}:${identifier}`;
}

/**
 * How many `*-verify` OTPs this caller IP asked to send to this contact in the last 24 hours. Per caller,
 * so someone else's requests cannot use up a person's own quota. TTL = 24 h from the first send.
 */
export function otpDailyKey(purpose: string, clientIp: string, identifier: string): string {
  return `otp:daily:${purpose}:${clientIp}:${identifier}`;
}

/** How many `*-verify` OTPs this contact was sent in the last 24 hours, from all callers together. */
export function otpDailyContactKey(purpose: string, identifier: string): string {
  return `otp:daily-contact:${purpose}:${identifier}`;
}

/**
 * The identifier `*-verify` OTPs keep their state, cooldown and lockout under: caller IP + contact. Anyone
 * can ask for an OTP to any contact, so keying these per caller stops a stranger's requests from
 * cancelling, rate-limiting or locking out the person's own OTP.
 */
export function callerScope(clientIp: string, identifier: string): string {
  return `${clientIp}|${identifier}`;
}

/**
 * Wrong-guess counter for a `*-verify` OTP in flight (keyed by callerScope), raised atomically before each
 * comparison so parallel guesses cannot overwrite each other's count. Lives as long as the OTP; a new
 * send starts it again.
 */
export function otpAttemptsKey(purpose: string, scope: string): string {
  return `otp:attempts:${purpose}:${scope}`;
}
