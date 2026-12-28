import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError } from 'class-validator';
import { BulkRejectPmuRowsDto } from 'src/module/xvi-fc/common/dto/bulk-reject-pmu-rows.dto';
import { BulkApproveEulbPmuRowsDto, BulkRejectEulbPmuRowsDto } from './eulb-pmu-bulk-rows.dto';

const ids = { stateId: '5dcf9d7316a06aed41c748ec', yearId: '606aaf854dff55e6c075d219' };
const strict = { whitelist: true, forbidNonWhitelisted: true };

/** Every failing path, nested ones as parent.child. */
function paths(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((e) => {
    const path = prefix ? `${prefix}.${e.property}` : e.property;
    return e.children?.length ? paths(e.children, path) : [path];
  });
}
const errorsOf = <T extends object>(cls: new () => T, body: Record<string, unknown>) =>
  paths(validateSync(plainToInstance(cls, body), strict));

describe('Elected Body bulk row DTOs', () => {
  const selection = { search: 'Alpha', electedBodyStatus: 'Constituted', expiryBefore: '2026-12-29' };

  it('accept the status and term-expiry filters for "select all matching"', () => {
    expect(errorsOf(BulkRejectEulbPmuRowsDto, { ...ids, selectAllMatching: selection, rejectionRemark: 'x' })).toEqual(
      [],
    );
    expect(errorsOf(BulkApproveEulbPmuRowsDto, { ...ids, selectAllMatching: selection })).toEqual([]);
  });

  it('keep the shared fields', () => {
    expect(errorsOf(BulkApproveEulbPmuRowsDto, { ...ids, rowIds: [ids.stateId], excludeRowIds: [] })).toEqual([]);
    expect(errorsOf(BulkApproveEulbPmuRowsDto, { ...ids, rowIds: ['nope'] })).toEqual(['rowIds']);
  });

  it('refuse a bad cutoff', () => {
    expect(
      errorsOf(BulkRejectEulbPmuRowsDto, { ...ids, selectAllMatching: { expiryBefore: 'soon' }, rejectionRemark: 'x' }),
    ).toEqual(['selectAllMatching.expiryBefore']);
  });

  it('leave the other forms refusing these filters', () => {
    expect(errorsOf(BulkRejectPmuRowsDto, { ...ids, selectAllMatching: selection, rejectionRemark: 'x' })).toEqual([
      'selectAllMatching.electedBodyStatus',
      'selectAllMatching.expiryBefore',
    ]);
  });
});
