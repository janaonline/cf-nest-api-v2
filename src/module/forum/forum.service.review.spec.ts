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
        { _id: threadObjectId },
        { $inc: { 'counts.bookmarks': 1 } },
        expect.objectContaining({ session }),
      );
    });

    it('rolls the bookmark back when the counter write fails, so a retry counts it again', async () => {
      const { db, sessions } = transactions();
      const thread = {
        db,
        exists: jest.fn().mockResolvedValue({ _id: threadId }),
        findOneAndUpdate: jest
          .fn()
          .mockReturnValueOnce({
            lean: () => ({ exec: () => Promise.reject(new Error('counter write failed')) }),
          })
          .mockReturnValueOnce(query({ counts: { bookmarks: 1 } })),
      };
      // The insert is part of the aborted transaction, so the retry inserts (and counts) it again.
      const bookmark = { updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }) };
      const service = build({ thread, bookmark });

      await expect(service.reactToThread(threadId, 'bookmark', true, user)).rejects.toThrow('counter write failed');
      expect(sessions[0].committed).toBe(false);

      const retry = await service.reactToThread(threadId, 'bookmark', true, user);
      expect(sessions[1].committed).toBe(true);
      expect(thread.findOneAndUpdate).toHaveBeenLastCalledWith(
        { _id: threadObjectId },
        { $inc: { 'counts.bookmarks': 1 } },
        expect.anything(),
      );
      expect(retry.bookmarkCount).toBe(1);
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
        { _id: threadObjectId },
        { $inc: { 'counts.likes': -1 } },
        expect.objectContaining({ session }),
      );
      // The recount and the repair write run in the transaction that also wrote the counter: a like
      // committed meanwhile conflicts with this write (and is retried) rather than being overwritten.
      expect(recount.seen).toEqual([session]);
      expect(thread.updateOne).toHaveBeenCalledWith(
        { _id: threadObjectId },
        { $set: { 'counts.likes': 0 } },
        { session },
      );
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
        { _id: threadObjectId },
        { $inc: { 'counts.likes': 0 } },
        expect.anything(),
      );
      expect(result.likeCount).toBe(4);
    });

    it('a target removed meanwhile aborts the transaction, undoing the membership change', async () => {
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
    const ulbAuthor = new Types.ObjectId();
    const goneAuthor = new Types.ObjectId();
    const thread = { distinct: jest.fn().mockResolvedValue([goneAuthor]) };
    const ulb = {
      find: jest.fn().mockReturnValue(query([ulbId])),
    };
    const state = { find: jest.fn().mockReturnValue(query([])) };
    const userModel = {
      find: jest
        .fn()
        // 1) candidate authors, 2) displayNames lookup, 3) which stored-name authors still exist
        .mockReturnValueOnce(query([ulbAuthor]))
        .mockReturnValueOnce(query([{ _id: ulbAuthor, name: 'Rakesh Sharma', role: 'ULB', ulb: ulbId }]))
        .mockReturnValueOnce(query([])),
    };
    ulb.find
      .mockReturnValueOnce(query([ulbId])) // ULBs whose name matches
      .mockReturnValueOnce(query([{ _id: ulbId, name: 'Kaithoon Municipality' }])); // displayNames
    const service = build({ thread, ulb, state, user: userModel });
    const result = await (
      service as unknown as {
        authorsMatching: (p: RegExp) => Promise<{ live: Types.ObjectId[]; orphaned: Types.ObjectId[] }>;
      }
    ).authorsMatching(/kaithoon/i);
    expect(result.live.map(String)).toEqual([String(ulbAuthor)]);
    expect(result.orphaned.map(String)).toEqual([String(goneAuthor)]);
  });
});
