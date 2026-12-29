import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GetDevolutionFormulaPmuRowsQueryDto } from './get-devolution-formula-pmu-rows-query.dto';

const errorsOf = (query: Record<string, unknown>) =>
  validateSync(plainToInstance(GetDevolutionFormulaPmuRowsQueryDto, query)).map((e) => e.property);

describe('GetDevolutionFormulaPmuRowsQueryDto', () => {
  it.each(['rowNumber', 'censusCode', 'ulbName', 'installment1Amount', 'installment2Amount', 'totalGrantAllocation'])(
    'sorts by %s',
    (sortBy) => expect(errorsOf({ sortBy, sortDir: 'desc' })).toEqual([]),
  );

  it('refuses a column outside the allowlist, or a non-string', () => {
    expect(errorsOf({ sortBy: 'devolutionFormula' })).toEqual(['sortBy']);
    expect(errorsOf({ sortBy: { $gt: '' } })).toEqual(['sortBy']);
    expect(errorsOf({ sortDir: 'up' })).toEqual(['sortDir']);
  });

  it('takes a search term up to 100 characters, and only as text', () => {
    expect(errorsOf({ search: 'nagar' })).toEqual([]);
    expect(errorsOf({ search: 'x'.repeat(101) })).toEqual(['search']);
    expect(errorsOf({ search: { $ne: '' } })).toEqual(['search']);
  });
});
