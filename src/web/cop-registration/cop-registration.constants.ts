/**
 * The two consents ticked in Step 1 (saved as separate answers). Bump COP_CONSENT_VERSION whenever either
 * wording changes, so each saved registration records which wording it agreed to.
 */
export const COP_CONSENT_VERSION = '2026-12-24';
export const COP_DISPLAY_CONSENT_TEXT =
  'I agree that signed-in ULB, State DMA and MoHUA users can see my email and mobile number.';
export const COP_STORE_CONSENT_TEXT =
  'I agree that you may store my information and contact me about future opportunities.';

/** Working days within which MoHUA replies after Step 2 (shown on the page and in email 3). */
export const COP_REPLY_DAYS = 15;

/** The emailed "Complete your profile" link works this long, or until Step 2 is submitted. */
export const COP_PROFILE_LINK_TTL_DAYS = 30;

/** Email 2 goes out automatically when Step 2 is not submitted within this long after Step 1. */
export const COP_PROFILE_LINK_DELAY_MS = 60 * 60 * 1000;

/** Minimum gap between two "Email me the link again" requests for one person. */
export const COP_RESEND_COOLDOWN_SECONDS = 60;

/** EmailTemplate slugs (DB-backed, seeded on boot, editable without a deploy). */
export const COP_EMAIL_TEMPLATES = {
  COMPLETE_PROFILE: 'cop-complete-profile',
  APPLICATION_RECEIVED: 'cop-application-received',
} as const;

/** Sender of the two CoP emails (overridable with COP_EMAIL_FROM). */
export const COP_DEFAULT_EMAIL_FROM = 'outreach@cityfinance.in';

/** Error codes a caller can branch on; `data.fields` names the form fields each one applies to. */
export const COP_ERROR_CODES = {
  CONTACT_NOT_VERIFIED: 'COP_CONTACT_NOT_VERIFIED',
  CONTACT_TAKEN: 'COP_CONTACT_TAKEN',
  INVALID_STATE: 'COP_INVALID_STATE',
  INVALID_CITY: 'COP_INVALID_CITY',
  INVALID_FIELDS: 'COP_INVALID_FIELDS',
  REGISTRATION_IN_PROGRESS: 'COP_REGISTRATION_IN_PROGRESS',
  CONSENT_CHANGED: 'COP_CONSENT_CHANGED',
  PROFILE_INCOMPLETE: 'COP_PROFILE_INCOMPLETE',
  LINK_INVALID: 'COP_LINK_INVALID',
  LINK_EXPIRED: 'COP_LINK_EXPIRED',
  RESEND_COOLDOWN: 'COP_RESEND_COOLDOWN',
  NOT_FOUND: 'COP_NOT_FOUND',
} as const;

export const COP_MESSAGES = {
  mobileNotVerified: 'Verify your mobile number with the OTP.',
  emailNotVerified: 'Verify your email address with the OTP.',
  mobileTaken: 'This mobile number is already registered on CityFinance.',
  emailTaken: 'This email address is already registered on CityFinance.',
  invalidState: 'Select a State.',
  invalidCity: 'Select a city from the list for your State.',
  registrationInProgress: 'A registration with this email address is already being saved. Try again in a moment.',
  consentChanged: 'The consent wording has changed. Reload the page, read it and agree again.',
  profileIncomplete:
    'You have already registered. Use the link we emailed you to complete your profile, or ask for the link again.',
  linkInvalid: 'This link is not valid. It may have been used already. Register again to get a new link.',
  linkExpired: 'This link has expired. Register again with the same mobile number and email to get a new link.',
  resendCooldown: 'We have just emailed you the link. Please wait a minute before asking again.',
  notFound: 'We could not find a registration to complete for this mobile number and email.',
} as const;

export type CopContactField = 'mobile' | 'email';
