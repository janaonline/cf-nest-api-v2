import { buildRowListSort } from './row-list-sort.util';

describe('buildRowListSort', () => {
  it('keeps the original row order when no sort is asked for', () => {
    expect(buildRowListSort()).toEqual({ rowNumber: 1 });
  });

  it('reverses the row order for a direction without a column (FC Unspent has no row number column)', () => {
    expect(buildRowListSort(undefined, 'desc')).toEqual({ rowNumber: -1 });
  });

  it('sorts by row number alone in either direction', () => {
    expect(buildRowListSort('rowNumber', 'desc')).toEqual({ rowNumber: -1 });
  });

  it('breaks ties on row number, so pages never repeat or skip rows', () => {
    const sort = buildRowListSort('rowStatus', 'desc');
    expect(sort).toEqual({ rowStatus: -1, rowNumber: 1 });
    expect(Object.keys(sort)).toEqual(['rowStatus', 'rowNumber']);
  });

  it('sorts ascending unless desc is asked for', () => {
    expect(buildRowListSort('ulbName')).toEqual({ ulbName: 1, rowNumber: 1 });
  });
});
