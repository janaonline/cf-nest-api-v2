import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Ip,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from 'src/module/auth/decorators/current-user.decorator';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { PermissionGuard } from 'src/module/auth/permission.guard';
import { RequirePermissions } from 'src/module/auth/require-permissions.decorator';
import { ParseObjectIdPipe } from 'src/common/pipes/parse-object-id.pipe';
import { xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import { assertReviewerAccess } from 'src/module/xvi-fc/common/utils/xvi-fc-reviewer-access.util';
import { isNationalDashboardScope } from 'src/module/xvi-fc/common/utils/xvi-fc-scope.util';
import { ApproveMohuaClaimLetterDto } from './mohua-claim-letters-approve.dto';
import { ReturnMohuaClaimLetterDto } from './mohua-claim-letters-return.dto';
import { DecideMohuaClaimLetterStateFormDto } from './mohua-claim-letters-state-form-decision.dto';
import { DecideMohuaClaimLetterUlbDto, DecideMohuaClaimLetterUlbsDto } from './mohua-claim-letters-ulb-decision.dto';
import { MOHUA_CLAIM_LETTER_REVIEWER_FORBIDDEN_MESSAGE } from './mohua-claim-letters.constants';
import { GetMohuaClaimLetterUlbsQueryDto, GetMohuaUlbEligibilityQueryDto } from './mohua-claim-letters-query.dto';
import { MohuaClaimLettersService } from './mohua-claim-letters.service';
import { MohuaUlbEligibilityService } from './mohua-ulb-eligibility.service';

/** Claim letter screens for MoHUA (and DoE, a read-only copy). Only the SO's approve and return decide a letter. */
@ApiTags('XVI-FC - MoHUA Claim Letters')
@ApiBearerAuth()
@Controller('xvi-fc/mohua/claim-letters')
@UseGuards(PermissionGuard)
@RequirePermissions(Permission.VIEW_STATUS_REPORTS)
export class MohuaClaimLettersController {
  constructor(
    private readonly service: MohuaClaimLettersService,
    private readonly ulbEligibilityService: MohuaUlbEligibilityService,
  ) {}

  @ApiOperation({ summary: 'One claim letter: its State-signed file and headline numbers' })
  @Get('letter/:claimLetterId')
  async getClaimLetter(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @CurrentUser() user: AuthUser,
  ) {
    this.assertViewScope(user);
    return xviFcSuccess('Claim letter fetched.', await this.service.getClaimLetter(claimLetterId));
  }

  @ApiOperation({
    summary: 'Approve a claim letter under review: it moves to Approved by SO and its ULB locks are acknowledged',
  })
  @Post('letter/:claimLetterId/approve')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS)
  async approve(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Body() dto: ApproveMohuaClaimLetterDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, MOHUA_CLAIM_LETTER_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess(
      'Claim letter approved.',
      await this.service.approve(claimLetterId, dto.expectedRevision, dto.remark, user, ip, userAgent),
    );
  }

  @ApiOperation({
    summary:
      'SO return of a claim letter under SO review: the letter goes to Returned for Correction and closes (its batch slot and ULB locks are freed); only the ULBs marked RETURNED (their picked forms and rows) and the State-wide items in the body reopen',
  })
  @Post('letter/:claimLetterId/return')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS)
  async returnForCorrection(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Body() dto: ReturnMohuaClaimLetterDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, MOHUA_CLAIM_LETTER_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess(
      'Claim letter returned for correction.',
      await this.service.returnForCorrection(claimLetterId, dto, user, ip, userAgent),
    );
  }

  @ApiOperation({
    summary:
      "The SO's mark on one ULB of a letter under SO review: APPROVED, RETURNED (forms, rows, remark) or PENDING (clears it). Nothing moves until the letter is approved or returned",
  })
  @Put('letter/:claimLetterId/ulb/:ulbId/decision')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS)
  async decideUlb(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Param('ulbId', ParseObjectIdPipe) ulbId: string,
    @Body() dto: DecideMohuaClaimLetterUlbDto,
    @CurrentUser() user: AuthUser,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, MOHUA_CLAIM_LETTER_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess('ULB decision saved.', await this.service.decideUlb(claimLetterId, ulbId, dto, user));
  }

  @ApiOperation({
    summary:
      "The SO's mark on SFC (22) or GTC (35) of a letter under SO review: APPROVED, RETURNED or PENDING (clears it). Nothing moves until the letter is approved or returned",
  })
  @Put('letter/:claimLetterId/state-form/:formId/decision')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS)
  async decideStateForm(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Param('formId', ParseIntPipe) formId: number,
    @Body() dto: DecideMohuaClaimLetterStateFormDto,
    @CurrentUser() user: AuthUser,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, MOHUA_CLAIM_LETTER_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess(
      'State form decision saved.',
      await this.service.decideStateForm(claimLetterId, formId, dto.status, user),
    );
  }

  @ApiOperation({
    summary:
      "The SO's return mark on several ULBs at once (e.g. every flagged Elected Body term): same forms and remark for each. ULBs eligible via exemption or already marked are skipped and listed",
  })
  @Put('letter/:claimLetterId/ulbs/decision')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS)
  async decideUlbs(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Body() dto: DecideMohuaClaimLetterUlbsDto,
    @CurrentUser() user: AuthUser,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, MOHUA_CLAIM_LETTER_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess('ULBs marked for return.', await this.service.decideUlbs(claimLetterId, dto, user));
  }

  @ApiOperation({ summary: 'The ULBs in one claim letter (search by name or census code, paged)' })
  // The list loads as the user scrolls, and coming back to it takes a request per 100 ULBs: 8 for a letter of 775.
  @Throttle({ default: { limit: 300, ttl: 60000 } })
  @Get('letter/:claimLetterId/ulbs')
  async getClaimLetterUlbs(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Query() query: GetMohuaClaimLetterUlbsQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    this.assertViewScope(user);
    return xviFcSuccess('Claim letter ULBs fetched.', await this.service.getClaimLetterUlbs(claimLetterId, query));
  }

  @ApiOperation({
    summary:
      "Every ULB of a State: eligible or not, each condition's status and the letter holding it (search, filters, paged). The condition check is cached 15 minutes; refresh=true rebuilds it",
  })
  @Get('ulb-eligibility/:stateId/:yearId/:installment')
  async getUlbEligibility(
    @Param('stateId', ParseObjectIdPipe) stateId: string,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Param('installment', ParseIntPipe) installment: number,
    @Query() query: GetMohuaUlbEligibilityQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    this.assertViewScope(user);
    return xviFcSuccess(
      'ULB eligibility fetched.',
      await this.ulbEligibilityService.getUlbEligibility(stateId, yearId, installment, query),
    );
  }

  @ApiOperation({ summary: "One state's claim letters waiting on MoHUA" })
  @Get('state/:stateId/:yearId/:installment')
  async listStateClaimLetters(
    @Param('stateId', ParseObjectIdPipe) stateId: string,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Param('installment', ParseIntPipe) installment: number,
    @CurrentUser() user: AuthUser,
  ) {
    this.assertViewScope(user);
    return xviFcSuccess(
      'State claim letters fetched.',
      await this.service.listStateClaimLetters(stateId, yearId, installment),
    );
  }

  @ApiOperation({ summary: 'Every state with its first-claim status, Installment allocation and amount claimed' })
  @Get(':yearId/:installment')
  async listStates(
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Param('installment', ParseIntPipe) installment: number,
    @CurrentUser() user: AuthUser,
  ) {
    this.assertViewScope(user);
    return xviFcSuccess('Claim letters by state fetched.', await this.service.listStates(yearId, installment));
  }

  /**
   * STATE users also hold VIEW_STATUS_REPORTS, but these screens span every state: MoHUA, DoE and PMU (both read-only,
   * for the national dashboard's claim figures) and ADMIN only.
   */
  private assertViewScope(user: AuthUser): void {
    if (!isNationalDashboardScope(user) && user.scope !== Scope.ADMIN) throw new ForbiddenException('Access denied');
  }
}
