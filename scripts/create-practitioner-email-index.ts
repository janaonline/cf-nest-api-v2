/**
 * Creates the `practitioner_email_unique` index on `users` (no two non-deleted PRACTITIONER users share
 * an email; web/cop-registration) and reports clearly if MongoDB refuses it.
 *
 * The same index is declared on UserSchema, so Mongoose autoIndex also tries to build it on startup, but a
 * failure there is only an index event and the app boots without it. Run this once per environment so a
 * failure is visible. Registration also takes a short per-email Redis lock, so it stays safe even while the
 * index is missing; the index is the database-level backstop.
 *
 * Prints the MongoDB version and any existing indexes on `email` first. Before MongoDB 5.0 a second index
 * on `{ email: 1 }` (e.g. a plain `email_1` created by the older app) is refused with IndexOptionsConflict;
 * if so, the script says so and exits non-zero.
 *
 * Re-runnable: an index that already exists with the same options is a no-op.
 *
 * Usage:
 *   npm run migrate:cop-practitioner-email-index             # create
 *   npm run migrate:cop-practitioner-email-index -- --dry-run # report only
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const USERS_COLLECTION = 'users';
const INDEX_NAME = 'practitioner_email_unique';
const INDEX_KEY = { email: 1 } as const;
const INDEX_OPTIONS = {
  name: INDEX_NAME,
  unique: true,
  partialFilterExpression: { role: 'PRACTITIONER', isDeleted: false },
};

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  const dryRun = process.argv.includes('--dry-run');

  await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME });
  const db = mongoose.connection.db!;
  const users = db.collection(USERS_COLLECTION);

  const { version } = await db.admin().serverInfo();
  console.log(`MongoDB ${version}`);

  const emailIndexes = (await users.indexes()).filter((ix) => Object.keys(ix.key).includes('email'));
  console.log(
    emailIndexes.length
      ? `Existing indexes on email:\n${emailIndexes.map((ix) => `  - ${ix.name} ${JSON.stringify(ix)}`).join('\n')}`
      : 'No existing index on email.',
  );

  const duplicates = await users
    .aggregate([
      { $match: INDEX_OPTIONS.partialFilterExpression },
      { $group: { _id: '$email', n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $limit: 20 },
    ])
    .toArray();
  if (duplicates.length) {
    console.error(`Cannot create ${INDEX_NAME}: these emails are shared by more than one practitioner:`);
    duplicates.forEach((d) => console.error(`  - ${String(d._id)} (${d.n} users)`));
    process.exitCode = 1;
    return;
  }

  if (dryRun) {
    console.log(`[dry-run] Would create ${INDEX_NAME} ${JSON.stringify(INDEX_KEY)} ${JSON.stringify(INDEX_OPTIONS)}`);
    return;
  }

  try {
    await users.createIndex(INDEX_KEY, INDEX_OPTIONS);
    console.log(`${INDEX_NAME} is in place.`);
  } catch (err) {
    const e = err as { codeName?: string; message?: string };
    console.error(`FAILED to create ${INDEX_NAME}: ${e.codeName ?? ''} ${e.message ?? String(err)}`);
    if (e.codeName === 'IndexOptionsConflict' || e.codeName === 'IndexKeySpecsConflict') {
      console.error(
        'Another index on { email: 1 } already exists and this MongoDB version allows only one. ' +
          'Registration still stays safe through its Redis lock; decide separately whether to replace that index.',
      );
    }
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => void mongoose.disconnect());
