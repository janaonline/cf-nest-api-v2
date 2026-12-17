import { Body, Controller, Get, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { ParseObjectIdPipe } from 'src/common/pipes/parse-object-id.pipe';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { CurrentUser } from 'src/module/auth/decorators/current-user.decorator';
import { AdminFormActionsService } from './admin-form-actions.service';
import {
  AdminFormActionDto,
  AdminFormBulkActionDto,
  AdminFormBulkPreviewQueryDto,
  AdminFormUlbsQueryDto,
} from './dto/admin-form-actions.dto';

/** Portal Admin only (checked in the service, like the manual-review routes). */
@ApiTags('XVI-FC - Admin - Form Actions')
@ApiBearerAuth()
@Controller('xvi-fc/admin/form-actions')
export class AdminFormActionsController {
  constructor(private readonly service: AdminFormActionsService) {}

  @ApiOperation({ summary: 'Forms that have Portal Admin actions configured for a design year' })
  @Get(':yearId/forms')
  listForms(@Param('yearId', ParseObjectIdPipe) yearId: string, @CurrentUser() user: AuthUser) {
    return this.service.listForms(yearId, user);
  }

  @ApiOperation({ summary: "A form's ULB list for the admin page: status, configured label, counts" })
  @Get(':formId/:yearId/ulbs')
  listUlbs(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Query() query: AdminFormUlbsQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.listUlbs(formId, yearId, query, user);
  }

  @ApiOperation({
    summary: "A State-wide bulk preview: the State's forms the action can reach, and those excluded with the reason",
  })
  @Get(':formId/:yearId/bulk-preview')
  previewBulk(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Query() query: AdminFormBulkPreviewQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.previewBulk(formId, yearId, query, user);
  }

  @ApiOperation({
    summary: 'Run one configured admin action on many ULBs (a selection, or a State-wide preview)',
    description:
      "Each ULB gets the single action's checks; one that fails is skipped with its reason, the rest are written " +
      '(status + log row together). 400 for remark / requested-by length, before any write.',
  })
  @ApiBody({ type: AdminFormBulkActionDto })
  @Post(':formId/:yearId/bulk')
  performBulk(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Body() dto: AdminFormBulkActionDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.service.performBulk(formId, yearId, dto, user, req);
  }

  @ApiOperation({ summary: "One ULB's form: status, available and blocked actions, and the audit log" })
  @Get(':formId/:yearId/ulb/:ulbId')
  getDetail(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Param('ulbId', ParseObjectIdPipe) ulbId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.getDetail(formId, yearId, ulbId, user);
  }

  @ApiOperation({
    summary: 'Run a configured admin action (e.g. Return to ULB)',
    description:
      'Re-checks the status the page showed (`expectedStatus`) and the form guards in one transaction with the log row. ' +
      '409 when the form changed or a guard blocks it (e.g. the ULB is in a claim letter); 400 for remark / requested-by length.',
  })
  @ApiBody({ type: AdminFormActionDto })
  @Post(':formId/:yearId/ulb/:ulbId')
  perform(
    @Param('formId', ParseIntPipe) formId: number,
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Param('ulbId', ParseObjectIdPipe) ulbId: string,
    @Body() dto: AdminFormActionDto,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.service.perform(formId, yearId, ulbId, dto, user, req);
  }
}
