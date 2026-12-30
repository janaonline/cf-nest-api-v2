import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/module/auth/decorators/roles.decorator';
import { Role } from 'src/module/auth/enum/role.enum';
import { RolesGuard } from 'src/module/auth/guards/roles.guard';
import {
  XviFcDigitizationEnqueueByFilterDto,
  XviFcDigitizationEnqueueDto,
  XviFcDigitizationListDto,
  XviFcDigitizationUlbsQueryDto,
} from '../dto/xvifc-digitization.dto';
import { XviFcDigitizationService } from './xvifc-digitization.service';

/** Admin page "16th FC AFS Digitization". Every reply carries `success`, so the global interceptor does not wrap it again. */
@ApiTags('XVI-FC - Admin - AFS Digitization')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles([Role.ADMIN, Role.AFS_ADMIN])
@Controller('xvi-fc/admin/afs-digitization')
export class XviFcDigitizationController {
  constructor(private readonly service: XviFcDigitizationService) {}

  @Get('filters')
  async filters() {
    return { success: true, data: await this.service.getFilters() };
  }

  @Get('filters/ulbs')
  async ulbs(@Query() query: XviFcDigitizationUlbsQueryDto) {
    return { success: true, data: await this.service.getUlbs(query.stateId) };
  }

  @Post('list')
  @HttpCode(HttpStatus.OK)
  list(@Body() body: XviFcDigitizationListDto) {
    return this.service.list(body);
  }

  @Get('metrics')
  metrics() {
    return this.service.getMetrics();
  }

  /** Queues the given rows (the page's selection) */
  @Post('enqueue')
  @HttpCode(HttpStatus.ACCEPTED)
  enqueue(@Body() body: XviFcDigitizationEnqueueDto) {
    return this.service.enqueue(body);
  }

  /** Filters once, queues every match */
  @Post('enqueue-by-filter')
  @HttpCode(HttpStatus.ACCEPTED)
  enqueueByFilter(@Body() body: XviFcDigitizationEnqueueByFilterDto) {
    return this.service.enqueueByFilter(body);
  }
}
