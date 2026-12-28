import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GetFcUnspentPmuRowsQueryDto } from './get-fc-unspent-pmu-rows-query.dto';

const errorsOf = (query: Record<string, unknown>) =>
  validateSync(plainToInstance(GetFcUnspentPmuRowsQueryDto, query)).map((e) => e.property);

describe('GetFcUnspentPmuRowsQueryDto', () => {
  it.each([
    'ulbName',
    'censusCode',
    'allocationAmount',
    'unspentAmount',
    'previousFcUnspentBalance',
    'eligibility',
    'rowStatus',
  ])('sorts by %s', (sortBy) => expect(errorsOf({ sortBy, sortDir: 'desc' })).toEqual([]));

  it('refuses a column outside the allowlist', () => {
    expect(errorsOf({ sortBy: 'rejectionRemark' })).toEqual(['sortBy']);
    expect(errorsOf({ sortBy: 'password' })).toEqual(['sortBy']);
  });

  it('reads eligibility from the query string as true or false', () => {
    expect(plainToInstance(GetFcUnspentPmuRowsQueryDto, { eligibility: 'false' }).eligibility).toBe(false);
    expect(errorsOf({ eligibility: 'true' })).toEqual([]);
    expect(errorsOf({ eligibility: 'maybe' })).toEqual(['eligibility']);
  });
});
