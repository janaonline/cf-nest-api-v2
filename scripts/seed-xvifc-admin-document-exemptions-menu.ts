/**
 * Puts "Document Exemptions" (TS-1398: State-wise document exemptions for Audited / Provisional) in the ADMIN XVI-FC
 * sidebar, inside the "Review" group right after "ULB Submissions", for every year that has an ADMIN menu
 * (`sidemenus`, one row set per year). The item's featureKey `document-exemptions` is the admin route of the same name.
 *
 * - Idempotent: a year whose item is already in place is skipped; an item an earlier run put at the end of the menu
 *   is moved into the Review group. A year with no "Review" group gets the item at the end of the menu instead.
 * - The side menu is cached with no TTL — after applying, run DELETE xvi-fc/admin/cache/side-menu.
 * - Run it only once the UI with the `document-exemptions` admin route is deployed.
 *
 * Usage:
 *   npm run seed:xvifc-admin-document-exemptions-menu                     # apply to every ADMIN menu year
 *   npm run seed:xvifc-admin-document-exemptions-menu -- --dry-run        # report only
 *   npm run seed:xvifc-admin-document-exemptions-menu -- --year <yearId>  # one year only
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const COLLECTION = 'sidemenus';
const SCOPE = { module: 'XVI-FC', role: 'ADMIN' };
const ITEM = { featureKey: 'document-exemptions', name: 'Document Exemptions', icon: 'bi bi-file-earmark-x' };
const GROUP_NAME = 'Review';
const AFTER_FEATURE_KEY = 'ulb-submissions';

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  const dryRun = process.argv.includes('--dry-run');
  const yearFlag = process.argv.includes('--year');
  const yearArg = yearFlag ? process.argv[process.argv.indexOf('--year') + 1] : undefined;
  // A bare `--year` must fail, not silently write to every year.
  if (yearFlag && !mongoose.isValidObjectId(yearArg)) throw new Error(`--year "${yearArg ?? ''}" is not a valid id`);

  await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME });
  const menu = mongoose.connection.db!.collection(COLLECTION);

  // Compared as ObjectIds: an id typed in upper case is still the same year.
  const onlyYear = yearArg ? new mongoose.Types.ObjectId(yearArg) : null;
  const years = (await menu.distinct('year', SCOPE)).filter(
    (year) => !onlyYear || onlyYear.equals(year as mongoose.Types.ObjectId),
  ) as mongoose.Types.ObjectId[];
  console.log(`${years.length} ADMIN menu year(s)${yearArg ? ` (limited to ${yearArg})` : ''}`);

  let changed = 0;
  for (const year of years) {
    const group = await menu.findOne({ ...SCOPE, year, parentId: null, type: 'group', name: GROUP_NAME });
    const existing = await menu.findOne({ ...SCOPE, year, featureKey: ITEM.featureKey });
    const now = new Date();

    if (!group) {
      // No Review group this year: keep the item at the end of the top-level menu.
      if (existing) {
        console.log(`  ${String(year)}: no "${GROUP_NAME}" group, item already present — skipped`);
        continue;
      }
      const last = await menu
        .find({ ...SCOPE, year, section: 'top', parentId: null })
        .sort({ sequence: -1 })
        .limit(1)
        .next();
      const sequence = Number(last?.sequence ?? 0) + 1;
      console.log(`  ${String(year)}: no "${GROUP_NAME}" group — add "${ITEM.name}" at the end (position ${sequence})`);
      if (!dryRun) await menu.insertOne(newItem(year, null, sequence, now));
      changed++;
      continue;
    }

    if (existing && String(existing.parentId) === String(group._id)) {
      console.log(`  ${String(year)}: "${ITEM.name}" already in "${GROUP_NAME}" — skipped`);
      continue;
    }

    // Right after ULB Submissions; later children move down one place.
    const after = await menu.findOne({ ...SCOPE, year, parentId: group._id, featureKey: AFTER_FEATURE_KEY });
    const lastChild = await menu
      .find({ ...SCOPE, year, parentId: group._id })
      .sort({ sequence: -1 })
      .limit(1)
      .next();
    const sequence = after ? Number(after.sequence) + 1 : Number(lastChild?.sequence ?? 0) + 1;
    console.log(
      `  ${String(year)}: ${existing ? 'move' : 'add'} "${ITEM.name}" into "${GROUP_NAME}" at position ${sequence}`,
    );
    if (dryRun) {
      changed++;
      continue;
    }

    await menu.updateMany(
      { ...SCOPE, year, parentId: group._id, sequence: { $gte: sequence }, featureKey: { $ne: ITEM.featureKey } },
      { $inc: { sequence: 1 } },
    );
    if (existing) {
      await menu.updateOne(
        { _id: existing._id },
        { $set: { parentId: group._id, section: 'top', type: 'item', sequence, modifiedAt: now } },
      );
    } else {
      await menu.insertOne(newItem(year, group._id, sequence, now));
    }
    changed++;
  }

  console.log(
    dryRun
      ? `Dry run — ${changed} year(s) would change, nothing written.`
      : `Changed ${changed} year(s). Now run DELETE xvi-fc/admin/cache/side-menu.`,
  );
  await mongoose.disconnect();
}

function newItem(year: mongoose.Types.ObjectId, parentId: mongoose.Types.ObjectId | null, sequence: number, now: Date) {
  return {
    ...SCOPE,
    year,
    name: ITEM.name,
    icon: ITEM.icon,
    section: 'top',
    type: 'item',
    parentId,
    featureKey: ITEM.featureKey,
    routerLink: null,
    isActive: true,
    sequence,
    createdAt: now,
    modifiedAt: now,
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
