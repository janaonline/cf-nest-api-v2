import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from 'src/module/auth/permissions.map';
import type { XviFcApiResponse } from 'src/module/xvi-fc/common/response/xvi-fc-api-response';
import { xviFcSuccess } from 'src/module/xvi-fc/common/response/xvi-fc-response.util';
import { State, type StateXviFcProfile } from 'src/schemas/state.schema';
import type { SaveStateDepartmentDto, SaveStatePfmsDto } from './dto/state-profile.dto';

export interface StateProfileView {
  departmentName: string;
  departmentEmail: string;
  departmentAddress: string;
  slsCode: string;
  /** Only the State Admin (Submitter) edits these. */
  canEdit: boolean;
}

const PROJECTION = { xviFcProfile: 1, slsCode: 1 } as const;

/**
 * The State's own XVI-FC details on its `states` document, for the State Team & Roles page: the department details in
 * `xviFcProfile` (with who saved them and when) and the PFMS SLS Code in the top-level `slsCode`.
 * STATE users only: the state is always the caller's own (`user.state`), never a request parameter.
 */
@Injectable()
export class StateProfileService {
  constructor(@InjectModel(State.name) private readonly stateModel: Model<State>) {}

  async get(user: AuthUser): Promise<XviFcApiResponse<StateProfileView>> {
    const stateId = this.ownStateId(user);
    const state = await this.stateModel.findById(stateId).select(PROJECTION).lean().exec();
    if (!state) throw new NotFoundException('State not found.');
    return xviFcSuccess('State details fetched.', this.toView(state, user));
  }

  saveDepartment(dto: SaveStateDepartmentDto, user: AuthUser): Promise<XviFcApiResponse<StateProfileView>> {
    return this.save(
      {
        'xviFcProfile.departmentName': dto.departmentName,
        'xviFcProfile.departmentEmail': dto.departmentEmail,
        'xviFcProfile.departmentAddress': dto.departmentAddress,
        'xviFcProfile.updatedBy': new Types.ObjectId(user._id),
        'xviFcProfile.updatedAt': new Date(),
      },
      user,
      'Department details saved.',
    );
  }

  savePfms(dto: SaveStatePfmsDto, user: AuthUser): Promise<XviFcApiResponse<StateProfileView>> {
    return this.save({ slsCode: dto.slsCode }, user, 'SLS Code saved.');
  }

  /** Sets only the given paths, so saving one card never overwrites the other. */
  private async save(
    $set: Record<string, unknown>,
    user: AuthUser,
    message: string,
  ): Promise<XviFcApiResponse<StateProfileView>> {
    const stateId = this.ownStateId(user);
    if (!this.canEdit(user)) throw new ForbiddenException('Only the State Admin can change these details.');

    const state = await this.stateModel
      .findByIdAndUpdate(stateId, { $set }, { new: true, projection: PROJECTION })
      .lean()
      .exec();
    if (!state) throw new NotFoundException('State not found.');
    return xviFcSuccess(message, this.toView(state, user));
  }

  private ownStateId(user: AuthUser): Types.ObjectId {
    if (user.scope !== Scope.STATE || !user.state || !Types.ObjectId.isValid(String(user.state))) {
      throw new ForbiddenException('Only State users can use the State details.');
    }
    return new Types.ObjectId(String(user.state));
  }

  private canEdit(user: AuthUser): boolean {
    return getEffectivePermissions(user).includes(Permission.MANAGE_USERS);
  }

  private toView(
    state: { xviFcProfile?: Partial<StateXviFcProfile>; slsCode?: string },
    user: AuthUser,
  ): StateProfileView {
    const profile = state.xviFcProfile;
    return {
      departmentName: profile?.departmentName ?? '',
      departmentEmail: profile?.departmentEmail ?? '',
      departmentAddress: profile?.departmentAddress ?? '',
      slsCode: state.slsCode ?? '',
      canEdit: this.canEdit(user),
    };
  }
}
