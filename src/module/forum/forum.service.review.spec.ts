import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import type { IAuthUser } from '../../common/interfaces/auth-user.interface';
import { Role } from '../auth/enum/role.enum';
import { ForumService } from './forum.service';

/** Chainable query stub: any of the query builder methods resolve to `value`. */
const query = <T>(value: T) => {
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'lean', 'sort', 'limit', 'session']) q[m] = () => q;
  q['exec'] = () => Promise.resolve(value);
  q['distinct'] = () => Promise.resolve(value);
  q['then'] = (resolve: (v: T) => unknown) => Promise.resolve(value).then(resolve);
  return q;
};

type Mock = Record<string, unknown>;

function build(models: {
  thread?: Mock;
  comment?: Mock;
  category?: Mock;
  like?: Mock;
  bookmark?: Mock;
  user?: Mock;
  ulb?: Mock;
  state?: Mock;
}) {
  const service = new ForumService(
    (models.thread ?? {}) as never,
    (models.comment ?? {}) as never,
    (models.category ?? {}) as never,
    (models.like ?? {}) as never,
    (models.bookmark ?? {}) as never,
    {} as never,
    {} as never,
    (models.user ?? {}) as never,
    {} as never,
    (models.ulb ?? {}) as never,
    (models.state ?? {}) as never,
  );
  return service;
}

const user: IAuthUser = { _id: new Types.ObjectId().toString(), role: Role.ULB };

describe('ForumService review fixes', () => {
  it('only inserts missing canonical categories; existing ones keep ADMIN edits', async () => {
    const category = { updateOne: jest.fn().mockResolvedValue({}) };
    await build({ category }).onModuleInit();
    for (const [, update] of category.updateOne.mock.calls as [unknown, Record<string, unknown>][]) {
      expect(update['$set']).toBeUndefined();
      expect(update['$setOnInsert']).toEqual(
        expect.objectContaining({
          name: expect.any(String) as unknown,
          description: expect.any(String) as unknown,
        }) as unknown,
      );
    }
  });

  it('refuses a reply to an unpublished or deleted thread', async () => {
    const thread = { exists: jest.fn().mockResolvedValue(null) };
    const service = build({ thread });
    await expect(
      service.addComment(new Types.ObjectId().toString(), { body: 'hello' }, user, {
        ipAddress: null,
        userAgent: null,
      }),
    ).rejects.toThrow(NotFoundException);
    expect(thread.exists).toHaveBeenCalledWith(
      expect.objectContaining({ isPublished: { $ne: false }, deletedAt: null }),
    );
  });

  describe('comment delete / restore batches', () => {
    const id = new Types.ObjectId();
    const threadId = new Types.ObjectId();

    it('soft-delete stamps one shared deletionBatch on the comments it removes', async () => {
      const comment = {
        find: jest.fn().mockReturnValue(query([])),
        updateMany: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      };
      const thread = { updateOne: jest.fn().mockResolvedValue({}) };
      await build({ comment, thread }).softDeleteComment(id, threadId, user._id);
      const [filter, update] = comment.updateMany.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
      ];
      expect(filter['deletedAt']).toBeNull(); // already-deleted replies keep their own batch
      expect(update.$set['deletionBatch']).toBeInstanceOf(Types.ObjectId);
    });

    it('restore brings back only the batch that removed this comment', async () => {
      const batch = new Types.ObjectId();
      const comment = {
        findById: jest.fn().mockReturnValue(query({ deletedAt: new Date(), deletionBatch: batch })),
        find: jest.fn().mockReturnValue(query([])),
        updateMany: jest.fn().mockResolvedValue({ modifiedCount: 2 }),
      };
      const thread = { updateOne: jest.fn().mockResolvedValue({}) };
      await build({ comment, thread }).restoreComment(id, threadId);
      const [filter] = comment.updateMany.mock.calls[0] as [Record<string, unknown>];
      expect(filter['deletionBatch']).toBe(batch);
    });

    it('restore of a comment deleted before batches existed matches its delete timestamp', async () => {
      const deletedAt = new Date('2026-11-01T10:00:00Z');
      const comment = {
        findById: jest.fn().mockReturnValue(query({ deletedAt, deletionBatch: null })),
        find: jest.fn().mockReturnValue(query([])),
        updateMany: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
      };
      const thread = { updateOne: jest.fn().mockResolvedValue({}) };
      await build({ comment, thread }).restoreComment(id, threadId);
      const [filter] = comment.updateMany.mock.calls[0] as [Record<string, unknown>];
      expect(filter).toEqual(expect.objectContaining({ deletionBatch: null, deletedAt }));
    });
  });

  describe('like / bookmark counters (membership + counter in one transaction)', () => {
    const threadId = new Types.ObjectId().toString();
    const threadObjectId = new Types.ObjectId(threadId);
    /** The counter update matches the thread only while it is still visible. */
    const visibleThread = { _id: threadObjectId, isPublished: { $ne: false }, deletedAt: null };

    /**
     * A transaction stand-in: runs the callback and "commits" only if it finishes, as Mongo does.
     * Each startSession() creates a fresh session, like the real driver.
     */
    function transactions() {
      const sessions: { committed: boolean }[] = [];
      const db = {
        startSession: jest.fn().mockImplementation(() => {
          const session = {
            committed: false,
            withTransaction: async (fn: () => Promise<void>) => {
              await fn();
              session.committed = true;
            },
            endSession: jest.fn().mockResolvedValue(undefined),
          };
          sessions.push(session);
          return Promise.resolve(session);
        }),
      };
      return { db, sessions };
    }

    /** `countDocuments(filter).session(s)` stub that records the session it ran in. */
    const countIn = (value: number) => {
      const seen: unknown[] = [];
      const fn = jest.fn().mockImplementation(() => ({
        session: (s: unknown) => {
          seen.push(s);
          return Promise.resolve(value);
        },
      }));
      return { fn, seen };
    };

    it('applies exactly the inserted bookmark to the count, inside the same transaction', async () => {
      const { db, sessions } = transactions();
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest.fn().mockReturnValue(query({ counts: { bookmarks: 3 } })),
      };
      const bookmark = { updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }) };
      const result = await build({ thread, bookmark }).reactToThread(threadId, 'bookmark', true, user);
      expect(result.bookmarkCount).toBe(3);
      const [session] = sessions;
      expect(session.committed).toBe(true);
      expect(bookmark.updateOne).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ upsert: true, session }),
      );
      expect(thread.findOneAndUpdate).toHaveBeenCalledWith(
        visibleThread,
        { $inc: { 'counts.bookmarks': 1 } },
        expect.objectContaining({ session }),
      );
    });

    it('rolls the bookmark back when the counter write fails, so a retry counts it again', async () => {
      // A tiny transactional store: writes made inside a transaction stay pending until it commits,
      // and are dropped if it aborts, so the test sees what actually persisted.
      const persisted = { bookmarks: new Set<string>(), counter: 0 };
      type Pending = { bookmarks: string[]; inc: number };
      const pendingOf = new Map<unknown, Pending>();
      const db = {
        startSession: jest.fn().mockImplementation(() => {
          const pending: Pending = { bookmarks: [], inc: 0 };
          const session = {
            withTransaction: async (fn: () => Promise<void>) => {
              await fn(); // throws -> nothing below runs, so the pending writes are discarded
              pending.bookmarks.forEach((key) => persisted.bookmarks.add(key));
              persisted.counter += pending.inc;
            },
            endSession: jest.fn().mockResolvedValue(undefined),
          };
          pendingOf.set(session, pending);
          return Promise.resolve(session);
        }),
      };
      let failCounterWrite = true;
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest
          .fn()
          .mockImplementation(
            (_filter: unknown, update: { $inc: Record<string, number> }, opts: { session: unknown }) => ({
              lean: () => ({
                exec: () => {
                  if (failCounterWrite) return Promise.reject(new Error('counter write failed'));
                  const pending = pendingOf.get(opts.session)!;
                  pending.inc += update.$inc['counts.bookmarks'];
                  return Promise.resolve({ counts: { bookmarks: persisted.counter + pending.inc } });
                },
              }),
            }),
          ),
      };
      const bookmark = {
        updateOne: jest.fn().mockImplementation((key: { userId: unknown }, _u: unknown, opts: { session: unknown }) => {
          const id = String(key.userId);
          if (persisted.bookmarks.has(id)) return Promise.resolve({ upsertedCount: 0 });
          pendingOf.get(opts.session)!.bookmarks.push(id);
          return Promise.resolve({ upsertedCount: 1 });
        }),
      };
      const service = build({ thread, bookmark });

      await expect(service.reactToThread(threadId, 'bookmark', true, user)).rejects.toThrow('counter write failed');
      expect(persisted.bookmarks.size).toBe(0); // the bookmark was rolled back with the counter
      expect(persisted.counter).toBe(0);

      failCounterWrite = false;
      const retry = await service.reactToThread(threadId, 'bookmark', true, user);
      expect(persisted.bookmarks.size).toBe(1); // inserted again on retry...
      expect(persisted.counter).toBe(1); // ...and counted exactly once
      expect(retry.bookmarkCount).toBe(1);
    });

    it('recounts when a change hides a negative legacy count (-1 + one like = 0)', async () => {
      const { db, sessions } = transactions();
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest.fn().mockReturnValue(query({ counts: { likes: 0 } })), // was -1
        updateOne: jest.fn().mockResolvedValue({}),
      };
      const recount = countIn(1); // the one real like
      const like = { updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }), countDocuments: recount.fn };
      const result = await build({ thread, like }).reactToThread(threadId, 'like', true, user);
      expect(recount.seen).toEqual([sessions[0]]);
      expect(thread.updateOne).toHaveBeenCalledWith(
        visibleThread,
        { $set: { 'counts.likes': 1 } },
        { session: sessions[0] },
      );
      expect(result.likeCount).toBe(1);
    });

    it('takes the normal path on a clean counter (first like: 0 -> 1, no recount)', async () => {
      const { db } = transactions();
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest.fn().mockReturnValue(query({ counts: { likes: 1 } })),
        updateOne: jest.fn(),
      };
      const like = { updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }), countDocuments: jest.fn() };
      const result = await build({ thread, like }).reactToThread(threadId, 'like', true, user);
      expect(like.countDocuments).not.toHaveBeenCalled();
      expect(thread.updateOne).not.toHaveBeenCalled();
      expect(result.likeCount).toBe(1);
    });

    it('a comment like re-checks inside the transaction that the comment is not deleted', async () => {
      const { db, sessions } = transactions();
      const commentId = new Types.ObjectId();
      const comment = {
        exists: jest.fn().mockResolvedValue({ _id: commentId }),
        findOneAndUpdate: jest.fn().mockReturnValue(query(null)), // deleted after the precheck
      };
      const thread = { db };
      const like = { updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }) };
      await expect(build({ thread, comment, like }).likeComment(String(commentId), true, user)).rejects.toThrow(
        NotFoundException,
      );
      expect(comment.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: commentId, deletedAt: null },
        { $inc: { 'counts.likes': 1 } },
        expect.anything(),
      );
      expect(sessions[0].committed).toBe(false); // the like insert is undone with the transaction
    });

    it('repairs a negative (drifted) count by recounting inside the same transaction', async () => {
      const { db, sessions } = transactions();
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest.fn().mockReturnValue(query({ counts: { likes: -1 } })),
        updateOne: jest.fn().mockResolvedValue({}),
      };
      const recount = countIn(0);
      const like = {
        deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }),
        countDocuments: recount.fn,
      };
      const result = await build({ thread, like }).reactToThread(threadId, 'like', false, user);
      const [session] = sessions;
      expect(thread.findOneAndUpdate).toHaveBeenCalledWith(
        visibleThread,
        { $inc: { 'counts.likes': -1 } },
        expect.objectContaining({ session }),
      );
      // The recount and the repair write run in the transaction that also wrote the counter: a like
      // committed meanwhile conflicts with this write (and is retried) rather than being overwritten.
      expect(recount.seen).toEqual([session]);
      expect(thread.updateOne).toHaveBeenCalledWith(visibleThread, { $set: { 'counts.likes': 0 } }, { session });
      expect(result.likeCount).toBe(0);
    });

    it('a repeated like that hits the unique index is retried and changes nothing', async () => {
      const { db } = transactions();
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest.fn().mockReturnValue(query({ counts: { likes: 4 } })),
      };
      const like = {
        updateOne: jest
          .fn()
          .mockRejectedValueOnce({ code: 11000 }) // the same user's other request inserted it first
          .mockResolvedValueOnce({ upsertedCount: 0 }), // the retry finds it already there
      };
      const result = await build({ thread, like }).reactToThread(threadId, 'like', true, user);
      expect(thread.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(thread.findOneAndUpdate).toHaveBeenCalledWith(
        visibleThread,
        { $inc: { 'counts.likes': 0 } },
        expect.anything(),
      );
      expect(result.likeCount).toBe(4);
    });

    it('a thread unpublished / deleted after the precheck aborts the transaction, undoing the bookmark', async () => {
      const { db, sessions } = transactions();
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest.fn().mockReturnValue(query(null)),
      };
      const bookmark = { updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }) };
      await expect(build({ thread, bookmark }).reactToThread(threadId, 'bookmark', true, user)).rejects.toThrow(
        NotFoundException,
      );
      // The transactional update only matches a still-visible thread.
      expect(thread.findOneAndUpdate).toHaveBeenCalledWith(visibleThread, expect.anything(), expect.anything());
      expect(sessions[0].committed).toBe(false);
    });
  });

  it('search finds State authors by their shown name "State DMA, <State>"', async () => {
    const gujarat = new Types.ObjectId();
    const stateAuthor = new Types.ObjectId();
    const thread = { distinct: jest.fn().mockResolvedValue([]) };
    const ulb = { find: jest.fn().mockReturnValue(query([])) };
    // Both the States list and the displayNames lookup return Gujarat.
    const state = { find: jest.fn().mockReturnValue(query([{ _id: gujarat, name: 'Gujarat' }])) };
    const userModel = {
      find: jest
        .fn()
        .mockReturnValueOnce(query([stateAuthor])) // candidates
        .mockReturnValueOnce(query([{ _id: stateAuthor, name: 'Jane Doe', role: 'STATE', state: gujarat }]))
        .mockReturnValueOnce(query([])),
    };
    const service = build({ thread, ulb, state, user: userModel });
    const search = (p: RegExp) =>
      (
        service as unknown as {
          authorsMatching: (p: RegExp) => Promise<{ live: Types.ObjectId[]; orphaned: Types.ObjectId[] }>;
        }
      ).authorsMatching(p);
    const result = await search(/dma/i);
    expect(result.live.map(String)).toEqual([String(stateAuthor)]);
    const [[candidateQuery]] = userModel.find.mock.calls as [[{ $or: Record<string, unknown>[] }]];
    expect(candidateQuery.$or).toContainEqual(expect.objectContaining({ state: { $in: [gujarat] } }) as unknown);
  });

  it('search matches the displayed author name, and stored names only for deleted accounts', async () => {
    const ulbId = new Types.ObjectId();
    const jaipurId = new Types.ObjectId();
    const ulbAuthor = new Types.ObjectId();
    const goneAuthor = new Types.ObjectId();
    // An existing account whose own (and stored) name contains "Kaithoon", but whose shown name is
    // its ULB, "Jaipur Municipality": the search must not find it either way.
    const renamedAuthor = new Types.ObjectId();
    const thread = { distinct: jest.fn().mockResolvedValue([goneAuthor, renamedAuthor]) };
    const ulb = {
      find: jest
        .fn()
        .mockReturnValueOnce(query([ulbId])) // ULBs whose name matches
        .mockReturnValueOnce(
          query([
            { _id: ulbId, name: 'Kaithoon Municipality' },
            { _id: jaipurId, name: 'Jaipur Municipality' },
          ]),
        ), // displayNames
    };
    const state = { find: jest.fn().mockReturnValue(query([])) };
    const userModel = {
      find: jest
        .fn()
        // 1) candidate authors, 2) displayNames lookup, 3) which stored-name authors still exist
        .mockReturnValueOnce(query([ulbAuthor, renamedAuthor]))
        .mockReturnValueOnce(
          query([
            { _id: ulbAuthor, name: 'Rakesh Sharma', role: 'ULB', ulb: ulbId },
            { _id: renamedAuthor, name: 'Kaithoon Office', role: 'ULB', ulb: jaipurId },
          ]),
        )
        .mockReturnValueOnce(query([renamedAuthor])), // goneAuthor's account no longer exists
    };
    const service = build({ thread, ulb, state, user: userModel });
    const result = await (
      service as unknown as {
        authorsMatching: (p: RegExp) => Promise<{ live: Types.ObjectId[]; orphaned: Types.ObjectId[] }>;
      }
    ).authorsMatching(/kaithoon/i);
    expect(result.live.map(String)).toEqual([String(ulbAuthor)]);
    expect(result.orphaned.map(String)).toEqual([String(goneAuthor)]);
    expect([...result.live, ...result.orphaned].map(String)).not.toContain(String(renamedAuthor));
  });
});
