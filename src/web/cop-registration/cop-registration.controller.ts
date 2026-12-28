import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from 'src/module/auth/decorators/public.decorator';
import { PRACTITIONER_LIMITS } from 'src/schemas/user/practitioner-profile.schema';
import { CopRegistrationService } from './cop-registration.service';
import type { UploadedCv } from './cop-registration.service';
import { CheckCopAvailabilityDto } from './dto/check-cop-availability.dto';
import { CitiesQueryDto, UlbsQueryDto } from './dto/cop-lookup-query.dto';
import { CompleteProfileMultipartDto, ProfileTokenDto } from './dto/complete-profile.dto';
import { RegisterCopDto } from './dto/register-cop.dto';
import { ResendProfileLinkDto } from './dto/resend-profile-link.dto';

/**
 * Public Community of Practitioners registration (TS-1625), no sign-in. Two steps: POST cop-registration
 * (Step 1) and POST cop-registration/profile (Step 2). The mobile and email OTPs go through auth/sendOtp
 * (purpose mobile-verify / email-verify) and auth/verifyMobileOtp / auth/verifyEmailOtp.
 */
@ApiTags('CoP Registration')
@Controller('cop-registration')
export class CopRegistrationController {
  constructor(private readonly copRegistrationService: CopRegistrationService) {}

  @Public()
  @Get('options')
  @ApiOperation({ summary: 'Option lists, States (with UTs), field limits and the two consent texts' })
  getOptions() {
    return this.copRegistrationService.getOptions();
  }

  @Public()
  @Get('cities')
  @ApiOperation({ summary: 'The City list for a State (Step 1); the server accepts only these for that State' })
  cities(@Query() query: CitiesQueryDto) {
    return this.copRegistrationService.citiesOf(query.stateId);
  }

  @Public()
  @Get('ulbs')
  @ApiOperation({ summary: 'ULBs of one or more States, for the Step 2 work blocks' })
  ulbs(@Query() query: UlbsQueryDto) {
    return this.copRegistrationService.ulbsOf(query.stateIds);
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
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary: 'Step 1: Register. Creates the practitioner (any experience, 0 years too) → { email, name, profileToken }',
  })
  @ApiResponse({ status: 400, description: 'Invalid field, unverified contact, city not in State, consent changed' })
  @ApiResponse({
    status: 409,
    description: 'COP_CONTACT_TAKEN, COP_PROFILE_INCOMPLETE or COP_REGISTRATION_IN_PROGRESS',
  })
  register(@Body() dto: RegisterCopDto) {
    return this.copRegistrationService.register(dto);
  }

  @Public()
  @Post('profile/lookup')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Who a "Complete your profile" link belongs to (400 COP_LINK_INVALID / COP_LINK_EXPIRED). The token goes in ' +
      'the body, so it never appears in a URL or a request log',
  })
  lookupProfile(@Body() dto: ProfileTokenDto) {
    return this.copRegistrationService.getProfileByToken(dto.token);
  }

  @Public()
  @Post('profile/link')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: '"Do this later": emails the "Complete your profile" link now (once)' })
  sendLinkLater(@Body() dto: ProfileTokenDto) {
    return this.copRegistrationService.sendLinkLater(dto.token);
  }

  @Public()
  @Post('profile/resend-link')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 3, ttl: 600000 } })
  @ApiOperation({
    summary: '"Email me the link again" after COP_PROFILE_INCOMPLETE; needs both OTP verification tokens',
  })
  resendLink(@Body() dto: ResendProfileLinkDto) {
    return this.copRegistrationService.resendProfileLink(dto);
  }

  @Public()
  @Post('profile')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @UseInterceptors(FileInterceptor('cv', { limits: { fileSize: PRACTITIONER_LIMITS.cvBytes, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Step 2: Complete your profile. Multipart: `data` (JSON, CompleteProfileDto) and optional `cv` (PDF, 5 MB)',
  })
  async completeProfile(@Body() body: CompleteProfileMultipartDto, @UploadedFile() cv?: UploadedCv) {
    const dto = await this.copRegistrationService.parseCompleteProfile(body.data);
    return this.copRegistrationService.completeProfile(dto, cv);
  }
}
