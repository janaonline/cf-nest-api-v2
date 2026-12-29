import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { Year, YearSchema } from 'src/schemas/year.schema';
import { ClaimLetterBatch, ClaimLetterBatchSchema } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { ClaimLetterBatchUlb, ClaimLetterBatchUlbSchema } from 'src/schemas/xvi-fc/state/claim-letter-batch-ulb.schema';
import { ClaimLetterUlbLock, ClaimLetterUlbLockSchema } from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import { GrantAllocation, GrantAllocationSchema } from 'src/schemas/xvi-fc/grant-allocation.schema';
import { XviFcCommonModule } from 'src/module/xvi-fc/common/xvi-fc-common.module';
import { ClaimLetterModule } from 'src/module/xvi-fc/state/claim-letter/claim-letter.module';
import {
  XviFcEligibilityExemption,
  XviFcEligibilityExemptionSchema,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import { OmUlb, OmUlbSchema } from 'src/schemas/xvi-fc/mohua/om-ulb.schema';
import { Om, OmSchema } from 'src/schemas/xvi-fc/mohua/om.schema';
import { RequestExemptionMohuaModule } from '../request-exemption/request-exemption-mohua.module';
import { AutoExemptionDetailsService } from './auto-exemption-details.service';
import { MohuaClaimLettersController } from './mohua-claim-letters.controller';
import { MohuaClaimLettersService } from './mohua-claim-letters.service';
import { MohuaUlbEligibilityService } from './mohua-ulb-eligibility.service';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import {
  ElectedUrbanLocalBodiesRow,
  ElectedUrbanLocalBodiesRowSchema,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import { EulbFormJsonConfigService } from 'src/module/xvi-fc/state/elected-urban-local-bodies/services/form-json/elected-urban-local-bodies-form-json.service';
import { MohuaClaimLetterExpiryService } from './mohua-claim-letter-expiry.service';

/** MoHUA-side claim letter screens — read-only, decoupled from the State-side claim-letter module. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: State.name, schema: StateSchema },
      { name: Year.name, schema: YearSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: ClaimLetterBatch.name, schema: ClaimLetterBatchSchema },
      { name: ClaimLetterBatchUlb.name, schema: ClaimLetterBatchUlbSchema },
      { name: ClaimLetterUlbLock.name, schema: ClaimLetterUlbLockSchema },
      { name: GrantAllocation.name, schema: GrantAllocationSchema },
      { name: XviFcEligibilityExemption.name, schema: XviFcEligibilityExemptionSchema },
      { name: OmUlb.name, schema: OmUlbSchema },
      { name: Om.name, schema: OmSchema },
      { name: ElectedUrbanLocalBodiesRow.name, schema: ElectedUrbanLocalBodiesRowSchema },
    ]),
    XviFcCommonModule,
    ClaimLetterModule,
    RequestExemptionMohuaModule,
    FormJsonModule,
  ],
  controllers: [MohuaClaimLettersController],
  providers: [
    MohuaClaimLettersService,
    MohuaUlbEligibilityService,
    AutoExemptionDetailsService,
    MohuaClaimLetterExpiryService,
    EulbFormJsonConfigService,
  ],
})
export class MohuaClaimLettersModule {}
