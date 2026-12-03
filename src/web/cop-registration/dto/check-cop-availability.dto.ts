import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, Matches, MaxLength, ValidateIf } from 'class-validator';
import { PRACTITIONER_LIMITS } from 'src/schemas/user/practitioner-profile.schema';
import { MOBILE_REGEX, VERIFICATION_TOKEN_REGEX } from './create-cop-registration.dto';

/**
 * Checked right after a contact passes its OTP, so the person learns early that it is already
 * registered. Each contact must come with the verificationToken its OTP returned: the endpoint answers
 * only for contacts the caller has just proven they own, so it cannot be used to probe other people's.
 */
export class CheckCopAvailabilityDto {
  @ApiPropertyOptional({ example: '9876543210' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s/g, '') : value))
  @Matches(MOBILE_REGEX, { message: 'Enter a 10-digit mobile number.' })
  mobile?: string;

  @ApiPropertyOptional({ description: 'Required with mobile: the token auth/verifyMobileOtp returned.' })
  @ValidateIf((o: CheckCopAvailabilityDto) => o.mobile !== undefined)
  @Matches(VERIFICATION_TOKEN_REGEX, { message: 'Verify your mobile number with the OTP.' })
  mobileVerificationToken?: string;

  @ApiPropertyOptional({ example: 'asha@example.com' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail({}, { message: 'Enter a valid email address.' })
  @MaxLength(PRACTITIONER_LIMITS.email.max)
  email?: string;

  @ApiPropertyOptional({ description: 'Required with email: the token auth/verifyEmailOtp returned.' })
  @ValidateIf((o: CheckCopAvailabilityDto) => o.email !== undefined)
  @Matches(VERIFICATION_TOKEN_REGEX, { message: 'Verify your email address with the OTP.' })
  emailVerificationToken?: string;
}
