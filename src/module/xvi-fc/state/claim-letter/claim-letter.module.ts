import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { XviFcCommonModule } from 'src/module/xvi-fc/common/xvi-fc-common.module';
import { ClaimLetterBatch, ClaimLetterBatchSchema } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { ClaimLetterBatchUlb, ClaimLetterBatchUlbSchema } from 'src/schemas/xvi-fc/state/claim-letter-batch-ulb.schema';
import { ClaimLetterUlbLock, ClaimLetterUlbLockSchema } from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import {
  ClaimLetterBatchHistory,
  ClaimLetterBatchHistorySchema,
} from 'src/schemas/xvi-fc/state/claim-letter-batch-history.schema';
import {
  DevolutionFormulaForm,
  DevolutionFormulaFormSchema,
} from 'src/schemas/xvi-fc/state/devolution-formula-form.schema';
import {
  DevolutionFormulaRow,
  DevolutionFormulaRowSchema,
} from 'src/schemas/xvi-fc/state/devolution-formula-row.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Year, YearSchema } from 'src/schemas/year.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import {
  XviFcUnspentStateForm,
  XviFcUnspentStateFormSchema,
} from 'src/schemas/xvi-fc/state/fc-unspent-state-form.schema';
import {
  XviFcUnspentStateFormRow,
  XviFcUnspentStateFormRowSchema,
} from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { XviFcSfcStatus, XviFcSfcStatusSchema } from 'src/schemas/xvi-fc/state/sfc-status.schema';
import { S3Service } from 'src/core/s3/s3.service';
import { ClaimLetterController } from './claim-letter.controller';
import { ClaimLetterService } from './services/main/claim-letter.service';
import { ClaimLetterEligibilityService } from './services/eligibility/claim-letter-eligibility.service';
import { ClaimLetterUlbOptionsService } from './services/ulb-options/claim-letter-ulb-options.service';
import { ClaimLetterUlbRowsService } from './services/ulb-rows/claim-letter-ulb-rows.service';
import { ClaimLetterAssemblyService } from './services/assembly/claim-letter-assembly.service';
import { ClaimLetterHistoryService } from './services/history/claim-letter-history.service';
import { ClaimLetterRecoveryService } from './services/recovery/claim-letter-recovery.service';
import { ClaimLetterDocumentService } from './services/document/claim-letter-document.service';
import { ClaimLetterDocxService } from './services/document/claim-letter-docx.service';
import { ClaimLetterFormJsonService } from './services/form-json/claim-letter-form-json.service';
import { ClaimLetterLetterDetailsService } from './services/letter-details/claim-letter-letter-details.service';
import { ClaimLetterActiveBatchService } from './services/active-batch/claim-letter-active-batch.service';
import { ClaimLetterFinalPdfService } from './services/final-pdf/claim-letter-final-pdf.service';
import { ClaimLetterSubmitService } from './services/submit/claim-letter-submit.service';
import { ClaimLetterFormStatusService } from './services/form-status/claim-letter-form-status.service';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import { AdminWorkflowModule } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ClaimLetterBatch.name, schema: ClaimLetterBatchSchema },
      { name: ClaimLetterBatchUlb.name, schema: ClaimLetterBatchUlbSchema },
      { name: ClaimLetterUlbLock.name, schema: ClaimLetterUlbLockSchema },
      { name: ClaimLetterBatchHistory.name, schema: ClaimLetterBatchHistorySchema },
      // Read-only: this module never writes to the collections below.
      { name: DevolutionFormulaForm.name, schema: DevolutionFormulaFormSchema },
      { name: DevolutionFormulaRow.name, schema: DevolutionFormulaRowSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: State.name, schema: StateSchema },
      { name: Year.name, schema: YearSchema },
      { name: User.name, schema: UserSchema },
      { name: XviFcUnspentStateForm.name, schema: XviFcUnspentStateFormSchema },
      { name: XviFcUnspentStateFormRow.name, schema: XviFcUnspentStateFormRowSchema },
      { name: XviFcSfcStatus.name, schema: XviFcSfcStatusSchema },
    ]),
    XviFcCommonModule,
    FormJsonModule,
    // SLB's log rows carry its configured status labels (ClaimLetterFormStatusService).
    AdminWorkflowModule,
  ],
  controllers: [ClaimLetterController],
  providers: [
    ClaimLetterService,
    ClaimLetterEligibilityService,
    ClaimLetterUlbOptionsService,
    ClaimLetterUlbRowsService,
    ClaimLetterAssemblyService,
    ClaimLetterHistoryService,
    ClaimLetterRecoveryService,
    ClaimLetterDocumentService,
    ClaimLetterDocxService,
    ClaimLetterLetterDetailsService,
    ClaimLetterActiveBatchService,
    ClaimLetterFinalPdfService,
    ClaimLetterSubmitService,
    ClaimLetterFormStatusService,
    ClaimLetterFormJsonService,
    S3Service,
  ],
  exports: [
    ClaimLetterService,
    ClaimLetterEligibilityService,
    ClaimLetterAssemblyService,
    ClaimLetterHistoryService,
    ClaimLetterFormStatusService,
    // The MoHUA OM reuses the letter's rows A-K.
    ClaimLetterDocumentService,
  ],
})
export class ClaimLetterModule {}
