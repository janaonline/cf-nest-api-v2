import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import { UlbEligibilityModule } from 'src/module/ulb-eligibility/ulb-eligibility.module';
import { UlbFormWorkflowAdaptersModule } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow-adapters.module';
import { XviFcCommonModule } from 'src/module/xvi-fc/common/xvi-fc-common.module';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import {
  XviFcEligibilityExemption,
  XviFcEligibilityExemptionSchema,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import { UlbFormsPmuController } from './ulb-forms-pmu.controller';
import { UlbFormsPmuService } from './services/ulb-forms-pmu.service';
import { UlbFormsPmuWorklistService } from './services/ulb-forms-pmu-worklist.service';

/** PMU review of ULB forms. Forms join through UlbFormWorkflowAdaptersModule. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: State.name, schema: StateSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: User.name, schema: UserSchema },
      { name: XviFcEligibilityExemption.name, schema: XviFcEligibilityExemptionSchema },
    ]),
    XviFcCommonModule,
    FormJsonModule,
    UlbEligibilityModule,
    UlbFormWorkflowAdaptersModule,
  ],
  controllers: [UlbFormsPmuController],
  providers: [UlbFormsPmuService, UlbFormsPmuWorklistService],
})
export class UlbFormsPmuModule {}
