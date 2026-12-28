/**
 * Removes the Community of Practitioners registrations made by the first version of the form (TS-1457),
 * whose `practitionerProfile` has none of the TS-1625 fields (`stage`, `registeredAt`, the two consents,
 * `ulbYearsOfExperience`) and may hold qualification / expertise values the new lists no longer have.
 *
 * TS-1457 never reached production (only dev and staging, where these are test registrations), so they are
 * deleted rather than migrated: their answers cannot be converted (there was one consent, not two, and no
 * ULB years). They are hard-deleted because the unique `mobile` index also covers deleted users, so a soft
 * delete would keep the number blocked for a fresh registration. Users MoHUA has approved are never touched.
 *
 * Reports by default; deletes only with --apply. Re-runnable.
 *
 * Usage:
 *   npm run migrate:cop-delete-legacy-practitioners              # report only
 *   npm run migrate:cop-delete-legacy-practitioners -- --apply   # delete
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const LEGACY_FILTER = {
  role: 'PRACTITIONER',
  status: { $ne: 'APPROVED' },
  'practitionerProfile.stage': { $exists: false },
};

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  const apply = process.argv.includes('--apply');

  await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME });
  const users = mongoose.connection.db!.collection('users');

  const legacy = await users
    .find(LEGACY_FILTER, { projection: { _id: 1, status: 1, createdAt: 1, isDeleted: 1 } })
    .toArray();
  console.log(`${legacy.length} TS-1457 practitioner registration(s) found.`);
  legacy
    .slice(0, 50)
    .forEach((u) =>
      console.log(
        `  - ${String(u._id)} status=${String(u.status)} deleted=${String(!!u.isDeleted)} created=${String(u.createdAt)}`,
      ),
    );

  if (!legacy.length) return;
  if (!apply) {
    console.log('Report only. Run with -- --apply to delete them.');
    return;
  }
  const { deletedCount } = await users.deleteMany({ ...LEGACY_FILTER, _id: { $in: legacy.map((u) => u._id) } });
  console.log(`Deleted ${deletedCount}.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => void mongoose.disconnect());
