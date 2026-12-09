import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Ip,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ParseObjectIdPipe } from 'src/common/pipes/parse-object-id.pipe';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { CurrentUser } from 'src/module/auth/decorators/current-user.decorator';
import { Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { PermissionGuard } from 'src/module/auth/permission.guard';
import { RequirePermissions } from 'src/module/auth/require-permissions.decorator';
import { XviFcFileRefDto } from 'src/module/xvi-fc/common/dto/xvi-fc-file-ref.dto';
import { xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import { assertReviewerAccess } from 'src/module/xvi-fc/common/utils/xvi-fc-reviewer-access.util';
import { isNationalDashboardScope } from 'src/module/xvi-fc/common/utils/xvi-fc-scope.util';
import { ResetOmDocumentDto, SaveOmDocumentDto } from './om-document.dto';
import { SaveOmDraftDto } from './om-draft.dto';
import { OM_REVIEWER_FORBIDDEN_MESSAGE } from './om.constants';
import { OmService } from './om.service';
import type { OmGeneratedFile } from './om.types';

/** Office Memorandums for verified claim letters. MoHUA issues them; DoE (read-only) and ADMIN can view. */
@ApiTags('XVI-FC - MoHUA Office Memorandum')
@ApiBearerAuth()
@Controller('xvi-fc/mohua/om')
@UseGuards(PermissionGuard)
@RequirePermissions(Permission.VIEW_STATUS_REPORTS)
export class OmController {
  constructor(private readonly service: OmService) {}

  @ApiOperation({ summary: "One verified claim letter's OM: content, editable fields, saved values, Generate counts" })
  @Get('letter/:claimLetterId/document')
  async getEditor(@Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string, @CurrentUser() user: AuthUser) {
    this.assertViewScope(user);
    return xviFcSuccess('Office Memorandum fetched.', await this.service.getEditor(claimLetterId));
  }

  @ApiOperation({ summary: "Autosave the OM draft's boxes (No., Dated)" })
  @ApiBody({ type: SaveOmDraftDto })
  @Patch('letter/:claimLetterId/draft')
  @RequirePermissions(Permission.ISSUE_OFFICE_MEMORANDUM)
  async saveDraft(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Body() dto: SaveOmDraftDto,
    @CurrentUser() user: AuthUser,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, OM_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess('Office Memorandum saved.', await this.service.saveDraft(claimLetterId, dto, user));
  }

  @ApiOperation({
    summary: 'Generate the OM (needs the OM No.); returns its editor view. A repeat call returns the same OM',
  })
  @Post('letter/:claimLetterId/generate')
  @RequirePermissions(Permission.ISSUE_OFFICE_MEMORANDUM)
  async generate(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, OM_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess(
      'Office Memorandum generated.',
      await this.service.generate(claimLetterId, user, ip, userAgent),
    );
  }

  @ApiOperation({
    summary:
      "Save the SO's edit of the OM, as a draft or generated (until the signed copy is uploaded); 409 on a stale revision",
  })
  @ApiBody({ type: SaveOmDocumentDto })
  @Put('letter/:claimLetterId/document')
  @RequirePermissions(Permission.ISSUE_OFFICE_MEMORANDUM)
  async saveDocument(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Body() dto: SaveOmDocumentDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, OM_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess(
      'Office Memorandum saved.',
      await this.service.saveDocument(claimLetterId, dto, user, ip, userAgent),
    );
  }

  @ApiOperation({ summary: 'Reset the OM to the system text (drops the edits, logged like an edit)' })
  @ApiBody({ type: ResetOmDocumentDto })
  @Post('letter/:claimLetterId/document/reset')
  @RequirePermissions(Permission.ISSUE_OFFICE_MEMORANDUM)
  async resetDocument(
    @Param('claimLetterId', ParseObjectIdPipe) claimLetterId: string,
    @Body() dto: ResetOmDocumentDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, OM_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess(
      'Office Memorandum reset.',
      await this.service.resetDocument(claimLetterId, dto, user, ip, userAgent),
    );
  }

  @ApiOperation({ summary: "Download an issued OM (PDF with the claim letter's annexures) again" })
  @Get(':omId/pdf')
  async downloadPdf(
    @Param('omId', ParseObjectIdPipe) omId: string,
    @CurrentUser() user: AuthUser,
  ): Promise<StreamableFile> {
    this.assertViewScope(user);
    return toPdf(await this.service.downloadPdf(omId));
  }

  @ApiOperation({
    summary:
      'Upload the signed OM from e-Office (PDF, max 5 MB); ?documentRevision= is a 409 if the OM was edited since that PDF',
  })
  @ApiBody({ type: XviFcFileRefDto })
  @Put(':omId/signed-file')
  @RequirePermissions(Permission.ISSUE_OFFICE_MEMORANDUM)
  async uploadSignedFile(
    @Param('omId', ParseObjectIdPipe) omId: string,
    @Body() fileRef: XviFcFileRefDto,
    @CurrentUser() user: AuthUser,
    @Ip() ip: string,
    @Headers('user-agent') userAgent: string,
    // The revision of the PDF that was signed; omitted by older clients (then not checked).
    @Query('documentRevision', new ParseIntPipe({ optional: true })) documentRevision?: number,
  ) {
    assertReviewerAccess(user, Scope.MOHUA, OM_REVIEWER_FORBIDDEN_MESSAGE);
    return xviFcSuccess(
      'Signed OM uploaded.',
      await this.service.uploadSignedFile(omId, fileRef, user, ip, userAgent, documentRevision),
    );
  }

  @ApiOperation({ summary: 'Issued OMs of the year and installment, newest first' })
  @Get('history/:yearId/:installment')
  async history(
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Param('installment', ParseIntPipe) installment: number,
    @CurrentUser() user: AuthUser,
  ) {
    this.assertViewScope(user);
    return xviFcSuccess('OM history fetched.', await this.service.history(yearId, installment));
  }

  @ApiOperation({ summary: 'States with verified claim letters, each letter with its OM status' })
  @Get(':yearId/:installment')
  async listStates(
    @Param('yearId', ParseObjectIdPipe) yearId: string,
    @Param('installment', ParseIntPipe) installment: number,
    @CurrentUser() user: AuthUser,
  ) {
    this.assertViewScope(user);
    return xviFcSuccess('Verified claim letters fetched.', await this.service.listStates(yearId, installment));
  }

  /**
   * STATE users also hold VIEW_STATUS_REPORTS, but OMs span every state: MoHUA, DoE and PMU (both read-only; PMU
   * monitors the OM history) and ADMIN only. Draft, generate and the signed upload stay MoHUA's.
   */
  private assertViewScope(user: AuthUser): void {
    if (!isNationalDashboardScope(user) && user.scope !== Scope.ADMIN) throw new ForbiddenException('Access denied');
  }
}

function toPdf(file: OmGeneratedFile): StreamableFile {
  return new StreamableFile(file.buffer as unknown as Uint8Array, {
    type: 'application/pdf',
    disposition: `attachment; filename="${file.fileName}"`,
  });
}
