/**
 * Adds "Document Exemptions" (TS-1398: State-wise document exemptions for Audited / Provisional) to the end of the
 * ADMIN XVI-FC sidebar, for every year that has an ADMIN menu (`sidemenus`, one row set per year). The item's
 * featureKey `document-exemptions` is the admin route of the same name.
 *
 * - Idempotent: a year that already has the item (by featureKey) is skipped.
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

  let added = 0;
  for (const year of years) {
    if (await menu.countDocuments({ ...SCOPE, year, featureKey: ITEM.featureKey })) {
      console.log(`  ${String(year)}: already has "${ITEM.name}" — skipped`);
      continue;
    }
    const topLevel = { ...SCOPE, year, section: 'top', parentId: null };
    const last = await menu.find(topLevel).sort({ sequence: -1 }).limit(1).next();
    const sequence = Number(last?.sequence ?? 0) + 1;
    console.log(`  ${String(year)}: add "${ITEM.name}" at position ${sequence}`);
    if (dryRun) continue;

    const now = new Date();
    await menu.insertOne({
      ...SCOPE,
      year,
      name: ITEM.name,
      icon: ITEM.icon,
      section: 'top',
      type: 'item',
      parentId: null,
      featureKey: ITEM.featureKey,
      routerLink: null,
      isActive: true,
      sequence,
      createdAt: now,
      modifiedAt: now,
    });
    added++;
  }

  console.log(
    dryRun ? 'Dry run — nothing written.' : `Added to ${added} year(s). Now run DELETE xvi-fc/admin/cache/side-menu.`,
  );
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
