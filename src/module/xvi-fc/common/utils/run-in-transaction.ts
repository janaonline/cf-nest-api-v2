import type { ClientSession, Connection } from 'mongoose';

/** Runs `work` in a Mongo transaction on `connection` (pass `model.db` for a model), always ending the session. */
export async function runInTransaction<R>(
  connection: Pick<Connection, 'startSession'>,
  work: (session: ClientSession) => Promise<R>,
): Promise<R> {
  const session = await connection.startSession();
  try {
    session.startTransaction();
    const result = await work(session);
    await session.commitTransaction();
    return result;
  } catch (err) {
    // After a failed commit the driver counts the session as committed; aborting then would throw and hide `err`.
    if (session.inTransaction()) await session.abortTransaction();
    throw err;
  } finally {
    await session.endSession();
  }
}
