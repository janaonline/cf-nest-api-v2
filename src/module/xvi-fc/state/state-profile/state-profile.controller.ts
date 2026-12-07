import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { CurrentUser } from 'src/module/auth/decorators/current-user.decorator';
import { Permission } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { PermissionGuard } from 'src/module/auth/permission.guard';
import { RequirePermissions } from 'src/module/auth/require-permissions.decorator';
import { SaveStateDepartmentDto, SaveStatePfmsDto } from './dto/state-profile.dto';
import { StateProfileService } from './state-profile.service';

/** The caller's own State: the service takes the state from the token and refuses every scope but STATE. Not under
 *  `xvi-fc/state/`: `GET xvi-fc/state/:stateId` (XviFcController) would take "profile" as a state id. */
@ApiTags('XVI-FC - State Profile')
@ApiBearerAuth()
@Controller('xvi-fc/state-profile')
export class StateProfileController {
  constructor(private readonly service: StateProfileService) {}

  @ApiOperation({ summary: "Get the State's department details and PFMS SLS Code" })
  @Get()
  get(@CurrentUser() user: AuthUser) {
    return this.service.get(user);
  }

  @ApiOperation({ summary: "Save the State's department details (State Admin)" })
  @ApiBody({ type: SaveStateDepartmentDto })
  @Put('department')
  @UseGuards(PermissionGuard)
  @RequirePermissions(Permission.MANAGE_USERS)
  saveDepartment(@Body() dto: SaveStateDepartmentDto, @CurrentUser() user: AuthUser) {
    return this.service.saveDepartment(dto, user);
  }

  @ApiOperation({ summary: "Save the State's PFMS SLS Code (State Admin)" })
  @ApiBody({ type: SaveStatePfmsDto })
  @Put('pfms')
  @UseGuards(PermissionGuard)
  @RequirePermissions(Permission.MANAGE_USERS)
  savePfms(@Body() dto: SaveStatePfmsDto, @CurrentUser() user: AuthUser) {
    return this.service.savePfms(dto, user);
  }
}
