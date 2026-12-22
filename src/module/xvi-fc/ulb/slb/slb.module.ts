import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import { SlbForm, SlbFormSchema } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { SlbFormLog, SlbFormLogSchema } from 'src/schemas/xvi-fc/ulb/slb-form-log.schema';
import { ClaimLetterBatch, ClaimLetterBatchSchema } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { ClaimLetterUlbLock, ClaimLetterUlbLockSchema } from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { Adc, AdcSchema } from 'src/schemas/adc.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import { Year, YearSchema } from 'src/schemas/year.schema';
import { UlbEligibilityModule } from 'src/module/ulb-eligibility/ulb-eligibility.module';
import { XviFcCommonModule } from '../../common/xvi-fc-common.module';
import { AdminWorkflowModule } from '../../common/admin-workflow/admin-workflow.module';
import { SlbController } from './slb.controller';
import { SlbService } from './slb.service';
import { SlbFormJsonConfigService } from './services/slb-form-json.service';
import { SlbAdminActionAdapter } from './services/slb-admin-action.adapter';
import { SlbSubmissionsListService } from './services/slb-submissions-list.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SlbForm.name, schema: SlbFormSchema },
      { name: SlbFormLog.name, schema: SlbFormLogSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: Adc.name, schema: AdcSchema },
      { name: Year.name, schema: YearSchema },
      { name: User.name, schema: UserSchema },
      // Read-only: the ULB-wise list leaves out UT ULBs.
      { name: State.name, schema: StateSchema },
      // Read-only, for the admin return's claim-letter guard.
      { name: ClaimLetterUlbLock.name, schema: ClaimLetterUlbLockSchema },
      { name: ClaimLetterBatch.name, schema: ClaimLetterBatchSchema },
    ]),
    XviFcCommonModule,
    FormJsonModule,
    UlbEligibilityModule,
    AdminWorkflowModule,
  ],
  controllers: [SlbController],
  providers: [SlbService, SlbFormJsonConfigService, SlbAdminActionAdapter, SlbSubmissionsListService],
  exports: [SlbService, SlbAdminActionAdapter],
})
export class SlbModule {}
