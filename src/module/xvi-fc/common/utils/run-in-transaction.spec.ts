import type { ClientSession, Connection } from 'mongoose';
import { runInTransaction } from './run-in-transaction';

describe('runInTransaction', () => {
  let open: boolean;
  let session: {
    startTransaction: jest.Mock;
    commitTransaction: jest.Mock;
    inTransaction: jest.Mock;
    abortTransaction: jest.Mock;
    endSession: jest.Mock;
  };
  let connection: Pick<Connection, 'startSession'>;

  beforeEach(() => {
    open = false;
    session = {
      startTransaction: jest.fn(() => {
        open = true;
      }),
      // Like the driver: once commit is called the session is no longer "in" a transaction, even if it failed.
      commitTransaction: jest.fn(() => {
        open = false;
        return Promise.resolve();
      }),
      inTransaction: jest.fn(() => open),
      abortTransaction: jest.fn(() => {
        open = false;
        return Promise.resolve();
      }),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    connection = { startSession: jest.fn().mockResolvedValue(session as unknown as ClientSession) };
  });

  it('commits and returns the work result', async () => {
    await expect(runInTransaction(connection, () => Promise.resolve('done'))).resolves.toBe('done');
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('aborts and rethrows when the work fails', async () => {
    const failure = new Error('work failed');
    await expect(runInTransaction(connection, () => Promise.reject(failure))).rejects.toBe(failure);
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('surfaces a failed commit as is, without an abort that would hide it', async () => {
    const commitError = Object.assign(new Error('commit failed'), { code: 112 });
    session.commitTransaction.mockImplementation(() => {
      open = false;
      return Promise.reject(commitError);
    });

    await expect(runInTransaction(connection, () => Promise.resolve('done'))).rejects.toBe(commitError);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });
});
