import { Role } from './enum/role.enum';

/** A PRACTITIONER may sign in only once MoHUA has approved the registration; every other role may. */
export function practitionerMayLogIn(user: { role?: string; status?: string }): boolean {
  return user.role !== Role.PRACTITIONER || user.status === 'APPROVED';
}

/**
 * Why a practitioner MoHUA has not approved cannot sign in, without the rejection reason (shared by OTP and
 * password login). NA = Step 1 done, Step 2 not yet (CoP registration).
 */
export function practitionerLoginRefusal(user: { status?: string }): string {
  if (user.status === 'REJECTED') return 'Your registration was not approved.';
  if (user.status === 'NA')
    return 'Your registration is not complete. Use the link we emailed you to complete your profile.';
  return "Your registration is waiting for MoHUA's review.";
}
