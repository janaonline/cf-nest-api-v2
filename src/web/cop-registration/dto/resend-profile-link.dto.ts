import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, Matches, MaxLength } from 'class-validator';
import { PRACTITIONER_LIMITS } from 'src/schemas/user/practitioner-profile.schema';
import { MOBILE_REGEX, VERIFICATION_TOKEN_REGEX } from './register-cop.dto';

/**
 * "Email me the link again", offered when someone who already did Step 1 registers again. Needs both OTP
 * verification tokens (checked read-only, not used up), so only the owner of the contacts can ask.
 */
export class ResendProfileLinkDto {
  @ApiProperty({ example: '9876543210' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s/g, '') : value))
  @Matches(MOBILE_REGEX, { message: 'Enter a 10-digit mobile number.' })
  mobile!: string;

  @ApiProperty({ example: 'asha@example.com' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail({}, { message: 'Enter a valid email address.' })
  @MaxLength(PRACTITIONER_LIMITS.email.max)
  email!: string;

  @ApiProperty()
  @Matches(VERIFICATION_TOKEN_REGEX, { message: 'Verify your mobile number with the OTP.' })
  mobileVerificationToken!: string;

  @ApiProperty()
  @Matches(VERIFICATION_TOKEN_REGEX, { message: 'Verify your email address with the OTP.' })
  emailVerificationToken!: string;
}
