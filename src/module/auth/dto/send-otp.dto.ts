import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MinLength } from 'class-validator';

export class SendOtpDto {
  @ApiProperty({
    description: 'Email address, census code, SB code, or 10-digit mobile number of the account',
    example: 'admin@cityfinance.in',
  })
  @IsString()
  @MinLength(1)
  @Transform(({ value }: { value: string }) => {
    const v = (value as string).trim();
    return v.includes('@') ? v.toLowerCase() : v;
  })
  identifier!: string;

  @ApiPropertyOptional({
    description:
      'Purpose of the OTP — controls the Redis key namespace. mobile-verify / email-verify check that a person ' +
      'owns a contact that need not belong to any account (no tokens; verify with verifyMobileOtp / verifyEmailOtp).',
    enum: ['login', 'forgot-password', 'mobile-verify', 'email-verify'],
    default: 'login',
  })
  @IsOptional()
  @IsString()
  @IsIn(['login', 'forgot-password', 'mobile-verify', 'email-verify'])
  purpose?: string;
}
