import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { buildPmuWorklistRows, type BuildPmuWorklistRowsParams } from './pmu-worklist.util';

/** A model whose `find` answers with `docs` through any chain of query calls. */
const modelOf = (docs: unknown[]) => {
  const query = {
    sort: () => query,
    skip: () => query,
    limit: () => query,
    select: () => query,
    lean: () => Object.assign(Promise.resolve(docs), { exec: () => Promise.resolve(docs) }),
  };
  return { find: () => query };
};

const states = Array.from({ length: 21 }, (_, i) => ({ _id: new Types.ObjectId(), name: `State ${i + 1}` }));

/** The worklist filtered to forms waiting for PMU, with `pending` of the 21 States waiting. */
const worklist = (pending: number, page?: number) =>
  buildPmuWorklistRows({
    stateModel: modelOf(states),
    formModel: modelOf(
      states.map((state, i) => ({
        state: state._id,
        currentFormStatus: i < pending ? FORM_STATUS.UNDER_REVIEW_BY_PMU : FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
        updatedAt: new Date(),
      })),
    ),
    yearId: String(new Types.ObjectId()),
    status: FORM_STATUS.UNDER_REVIEW_BY_PMU,
    page,
    limit: 20,
  } as unknown as BuildPmuWorklistRowsParams<unknown>);

describe('buildPmuWorklistRows paging', () => {
  it('returns the page asked for', async () => {
    const result = await worklist(21, 2);
    expect(result).toMatchObject({ page: 2, limit: 20, total: 21 });
    expect(result.rows.map((r) => r.stateName)).toEqual(['State 21']);
  });

  it('returns the last page when the one asked for no longer exists', async () => {
    const result = await worklist(20, 2);
    expect(result).toMatchObject({ page: 1, limit: 20, total: 20 });
    expect(result.rows).toHaveLength(20);
  });

  it('returns page 1 for an empty list, and when no page is asked for', async () => {
    expect(await worklist(0, 3)).toMatchObject({ page: 1, total: 0, rows: [] });
    expect((await worklist(21)).page).toBe(1);
  });
});
