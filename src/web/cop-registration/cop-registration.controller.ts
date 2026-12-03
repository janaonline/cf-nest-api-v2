import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from 'src/module/auth/decorators/public.decorator';
import { CopRegistrationService } from './cop-registration.service';
import { CheckCopAvailabilityDto } from './dto/check-cop-availability.dto';
import { CreateCopRegistrationDto } from './dto/create-cop-registration.dto';

/**
 * Public Community of Practitioners registration. No sign-in. The mobile and email OTPs go through
 * auth/sendOtp (purpose mobile-verify / email-verify) and auth/verifyMobileOtp / auth/verifyEmailOtp.
 */
@ApiTags('CoP Registration')
@Controller('cop-registration')
export class CopRegistrationController {
  constructor(private readonly copRegistrationService: CopRegistrationService) {}

  @Public()
  @Get('options')
  @ApiOperation({ summary: 'Qualifications, areas of expertise, States (with UTs), field limits and consent text' })
  getOptions() {
    return this.copRegistrationService.getOptions();
  }

  @Public()
  @Post('check-availability')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Whether a just-verified mobile number / email is free to register. Each contact needs the ' +
      'verificationToken its OTP returned (400 COP_CONTACT_NOT_VERIFIED otherwise); the pass is not used up',
  })
  checkAvailability(@Body() dto: CheckCopAvailabilityDto) {
    return this.copRegistrationService.checkAvailability(dto);
  }

  @Public()
  @Post()
  // Generous on purpose: a person may correct the form a few times. The OTP verification tokens, which are
  // used up on a successful claim, are the real gate.
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Submit a registration; saves a PRACTITIONER user with status PENDING' })
  @ApiResponse({ status: 201, description: 'Registration received' })
  @ApiResponse({
    status: 400,
    description: 'Invalid field, or a contact not verified by OTP (COP_CONTACT_NOT_VERIFIED)',
  })
  @ApiResponse({ status: 409, description: 'Mobile number or email already registered (COP_CONTACT_TAKEN)' })
  register(@Body() dto: CreateCopRegistrationDto) {
    return this.copRegistrationService.register(dto);
  }
}
