import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GetEulbPmuRowsQueryDto } from './get-eulb-pmu-rows-query.dto';

const errorsOf = (query: Record<string, unknown>) =>
  validateSync(plainToInstance(GetEulbPmuRowsQueryDto, query)).map((e) => e.property);

describe('GetEulbPmuRowsQueryDto', () => {
  it.each(['ulbName', 'censusCode', 'electedBodyStatus', 'dateOfConstitution', 'dateOfExpiry', 'rowStatus'])(
    'sorts by %s',
    (sortBy) => expect(errorsOf({ sortBy, sortDir: 'asc' })).toEqual([]),
  );

  it('refuses a column outside the allowlist', () => {
    expect(errorsOf({ sortBy: 'remarks' })).toEqual(['sortBy']);
    expect(errorsOf({ sortBy: 'password' })).toEqual(['sortBy']);
  });

  it('takes the elected body status only as text, up to 50 characters', () => {
    expect(errorsOf({ electedBodyStatus: 'Not Constituted' })).toEqual([]);
    expect(errorsOf({ electedBodyStatus: 'x'.repeat(51) })).toEqual(['electedBodyStatus']);
    expect(errorsOf({ electedBodyStatus: { $ne: '' } })).toEqual(['electedBodyStatus']);
    expect(errorsOf({ electedBodyStatus: ['Constituted', 'Not Constituted'] })).toEqual(['electedBodyStatus']);
  });
});

describe('GetEulbPmuRowsQueryDto term expiry', () => {
  it('takes the cutoff only as a YYYY-MM-DD day', () => {
    expect(errorsOf({ expiryBefore: '2026-12-29' })).toEqual([]);
    expect(errorsOf({ expiryBefore: '29/12/2026' })).toEqual(['expiryBefore']);
    expect(errorsOf({ expiryBefore: { $gt: '' } })).toEqual(['expiryBefore']);
  });

  it('reads flaggedOnly from the query string', () => {
    expect(plainToInstance(GetEulbPmuRowsQueryDto, { flaggedOnly: 'true' }).flaggedOnly).toBe(true);
    expect(plainToInstance(GetEulbPmuRowsQueryDto, { flaggedOnly: 'false' }).flaggedOnly).toBe(false);
    expect(errorsOf({ flaggedOnly: 'yes' })).toEqual(['flaggedOnly']);
  });
});
