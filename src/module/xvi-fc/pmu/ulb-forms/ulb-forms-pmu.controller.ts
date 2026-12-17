import { Body, Controller, Get, Headers, Ip, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ParseObjectIdPipe } from 'src/common/pipes/parse-object-id.pipe';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { CurrentUser } from 'src/module/auth/decorators/current-user.decorator';
import { Permission } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { PermissionGuard } from 'src/module/auth/permission.guard';
import { RequirePermissions } from 'src/module/auth/require-permissions.decorator';
import {
  UlbFormPmuActionDto,
  UlbFormPmuDecideDto,
  UlbFormPmuReturnDto,
  UlbFormsPmuBulkApproveDto,
  UlbFormsPmuWorklistQueryDto,
} from './dto/ulb-forms-pmu.dto';
import { UlbFormsPmuService } from './services/ulb-forms-pmu.service';

@ApiTags('XVI-FC - PMU Review - ULB forms')
@ApiBearerAuth()
@Controller('xvi-fc/pmu/ulb-forms')
@UseGuards(PermissionGuard)
export class UlbFormsPmuController {
  constructor(private readonly service: UlbFormsPmuService) {}

  @ApiOperation({ summary: 'ULB forms in PMU review for a year' })
  @Get('forms/:yearId')
  @RequirePermissions(Permission.REVIEW_STATE_SUBMISSIONS_PMU)
  getForms(@Param('yearId', ParseObjectIdPipe) yearId: string, @CurrentUser() user: AuthUser) {
    return this.service.getForms(yearId, user);
  }

  @ApiOperation({ summary: 'PMU worklist of one ULB form across states' })
  @Get('worklist/:yearId')
  @RequirePermissions(Permission.REVIEW_STATE_SUBMISSIONS_PMU)
  getWorklist(
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Query() query: UlbFormsPmuWorklistQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.getWorklist(yearId, query, user);
  }

  @ApiOperation({ summary: "One ULB's forms with PMU status and permissions" })
  @Get('ulb/:ulbId/:yearId')
  @RequirePermissions(Permission.REVIEW_STATE_SUBMISSIONS_PMU)
  getUlbReview(
    @Param('ulbId', ParseObjectIdPipe) ulbId: string,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.getUlbReview(ulbId, yearId, user);
  }

  @ApiOperation({ summary: 'Approve forms pending PMU review: chosen ids or every match' })
  @Post('bulk-approve')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS_PMU)
  bulkApprove(
    @Body() dto: UlbFormsPmuBulkApproveDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    return this.service.bulkApprove(dto, user, ip, userAgent);
  }

  @ApiOperation({ summary: 'Approve a ULB form (8 -> 15)' })
  @Post(':formId/:id/approve')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS_PMU)
  approve(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UlbFormPmuDecideDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    return this.service.approve(formId, id, dto, user, ip, userAgent);
  }

  @ApiOperation({ summary: 'Return a ULB form to the ULB (8 -> 14)' })
  @Post(':formId/:id/return')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS_PMU)
  returnForm(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UlbFormPmuReturnDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    return this.service.returnForm(formId, id, dto, user, ip, userAgent);
  }

  @ApiOperation({ summary: "Undo PMU's own approve or return (15/14 -> 8)" })
  @Post(':formId/:id/undo')
  @RequirePermissions(Permission.APPROVE_STATE_SUBMISSIONS_PMU)
  undo(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: UlbFormPmuActionDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    return this.service.undo(formId, id, dto, user, ip, userAgent);
  }
}
