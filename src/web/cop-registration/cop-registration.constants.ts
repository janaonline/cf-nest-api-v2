/**
 * The consent the person ticks on the form. Bump COP_CONSENT_VERSION whenever the wording changes, so each
 * saved registration records which wording it agreed to (users.practitionerProfile.consent.version).
 */
export const COP_CONSENT_VERSION = '2026-12-02';
export const COP_CONSENT_TEXT =
  'I agree that signed-in ULB, State DMA and MoHUA users can see my email and mobile number.';

/** Error codes a caller can branch on; `data.fields` names the form fields each one applies to. */
export const COP_ERROR_CODES = {
  CONTACT_NOT_VERIFIED: 'COP_CONTACT_NOT_VERIFIED',
  CONTACT_TAKEN: 'COP_CONTACT_TAKEN',
  INVALID_STATE: 'COP_INVALID_STATE',
  REGISTRATION_IN_PROGRESS: 'COP_REGISTRATION_IN_PROGRESS',
  CONSENT_CHANGED: 'COP_CONSENT_CHANGED',
} as const;

export const COP_MESSAGES = {
  mobileNotVerified: 'Verify your mobile number with the OTP.',
  emailNotVerified: 'Verify your email address with the OTP.',
  mobileTaken: 'This mobile number is already registered on CityFinance.',
  emailTaken: 'This email address is already registered on CityFinance.',
  invalidState: 'Select a State.',
  registrationInProgress: 'A registration with this email address is already being saved. Try again in a moment.',
  consentChanged: 'The consent wording has changed. Reload the page, read it and agree again.',
  received: 'Registration received',
} as const;

export type CopContactField = 'mobile' | 'email';
