import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Types } from 'mongoose';
import {
  UlbFormPmuDecideDto,
  UlbFormPmuReturnDto,
  UlbFormsPmuBulkApproveDto,
  UlbFormsPmuWorklistQueryDto,
} from './ulb-forms-pmu.dto';

const errorsOf = <T extends object>(cls: new () => T, body: Record<string, unknown>) =>
  validateSync(plainToInstance(cls, body)).map((e) => e.property);

describe('PMU ULB form DTOs', () => {
  it('needs the State approval time the page showed on approve, null allowed', () => {
    expect(errorsOf(UlbFormPmuDecideDto, { expectedStatus: 8 })).toEqual(['expectedStateDecidedAt']);
    expect(errorsOf(UlbFormPmuDecideDto, { expectedStatus: 8, expectedStateDecidedAt: null })).toEqual([]);
    expect(errorsOf(UlbFormPmuDecideDto, { expectedStatus: 8, expectedStateDecidedAt: 'yesterday' })).toEqual([
      'expectedStateDecidedAt',
    ]);
    expect(
      errorsOf(UlbFormPmuDecideDto, { expectedStatus: 8, expectedStateDecidedAt: '2026-12-10T06:30:00.000Z' }),
    ).toEqual([]);
  });

  it('checks the return remark length after trimming', () => {
    const base = { expectedStatus: 8, expectedStateDecidedAt: null };
    expect(errorsOf(UlbFormPmuReturnDto, { ...base, remark: '          x' })).toEqual(['remark']);
    expect(errorsOf(UlbFormPmuReturnDto, { ...base, remark: '  Balance sheet is unsigned  ' })).toEqual([]);
  });

  it('filters the worklist on the earlier stages and auto exemptions, and on exemption requests by their own param', () => {
    expect(errorsOf(UlbFormsPmuWorklistQueryDto, { formId: '30', status: '2,3,4,12,8' })).toEqual([]);
    expect(errorsOf(UlbFormsPmuWorklistQueryDto, { formId: '30', status: '6' })).toEqual(['status']);
    const query = plainToInstance(UlbFormsPmuWorklistQueryDto, { formId: '30', exemptionStatus: '5,6,7' });
    expect(query.exemptionStatus).toEqual([5, 6, 7]);
    expect(validateSync(query)).toEqual([]);
    expect(errorsOf(UlbFormsPmuWorklistQueryDto, { formId: '30', exemptionStatus: '8' })).toEqual(['exemptionStatus']);
  });

  it('needs listedAt on a bulk approve', () => {
    const body = { formId: 30, yearId: new Types.ObjectId().toString(), ids: [new Types.ObjectId().toString()] };
    expect(errorsOf(UlbFormsPmuBulkApproveDto, body)).toEqual(['listedAt']);
    expect(errorsOf(UlbFormsPmuBulkApproveDto, { ...body, listedAt: '2026-12-17T05:00:00.000Z' })).toEqual([]);
  });
});
