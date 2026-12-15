/**
 * Adds a "National Overview" item to the MoHUA and PMU sidebars, inside the "Grant Management" group right after
 * "Claims & Submissions", for every year that has an XVI-FC menu for that role (the sidebar lives in the
 * `sidemenus` collection, one row set per year). The item is an external link (`url` + `target: '_blank'`, the
 * same shape as Submit Feedback), so it opens the national status dashboard in a new tab and needs no UI route.
 *
 * - Takes Claims & Submissions' sequence + 1 (last in the group if that item is missing); later items in the group
 *   move down only if that slot is already taken.
 * - A year without the Grant Management group is skipped — run seed:xvifc-mohua-claims-menu first.
 * - Idempotent: a role + year that already has an item with this url is skipped.
 * - The side menu is cached with no TTL — after applying, run DELETE xvi-fc/admin/cache/side-menu.
 *
 * Usage:
 *   npm run seed:xvifc-national-overview-menu                     # apply to every MoHUA + PMU menu year
 *   npm run seed:xvifc-national-overview-menu -- --dry-run        # report only
 *   npm run seed:xvifc-national-overview-menu -- --year <yearId>  # one year only
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const COLLECTION = 'sidemenus';
const MODULE = 'XVI-FC';
const ROLES = ['MOHUA', 'MOHUA_PMU'] as const;
const NAME = 'National Overview';
const URL = 'https://xvi-fc.vercel.app/status-dashboard.html#ulbs';
const GROUP_NAME = 'Grant Management';
const AFTER_FEATURE_KEY = 'claims-submission';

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

  let added = 0;
  for (const role of ROLES) {
    const scope = { module: MODULE, role };
    const years = (await menu.distinct('year', scope)).filter(
      (year) => !yearArg || String(year) === yearArg,
    ) as mongoose.Types.ObjectId[];
    console.log(`${role}: ${years.length} menu year(s)${yearArg ? ` (limited to ${yearArg})` : ''}`);

    for (const year of years) {
      if (await menu.countDocuments({ ...scope, year, url: URL })) {
        console.log(`  ${String(year)}: already has the item — skipped`);
        continue;
      }

      const group = await menu.findOne({
        ...scope,
        year,
        section: 'top',
        parentId: null,
        type: 'group',
        name: GROUP_NAME,
      });
      if (!group) {
        console.log(`  ${String(year)}: no "${GROUP_NAME}" group — skipped (run seed:xvifc-mohua-claims-menu first)`);
        continue;
      }

      const inGroup = { ...scope, year, parentId: group._id };
      const after = await menu.findOne({ ...inGroup, featureKey: AFTER_FEATURE_KEY }, { projection: { sequence: 1 } });
      const last = await menu.find(inGroup).sort({ sequence: -1 }).limit(1).next();
      const sequence = after ? Number(after.sequence) + 1 : Number(last?.sequence ?? 0) + 1;
      const slotTaken = (await menu.countDocuments({ ...inGroup, sequence })) > 0;
      const toShift = slotTaken ? await menu.countDocuments({ ...inGroup, sequence: { $gte: sequence } }) : 0;
      console.log(
        `  ${String(year)}: add "${NAME}" in "${GROUP_NAME}" at position ${sequence}, moving ${toShift} item(s) down`,
      );

      if (dryRun) continue;

      const now = new Date();
      if (toShift) await menu.updateMany({ ...inGroup, sequence: { $gte: sequence } }, { $inc: { sequence: 1 } });
      await menu.insertOne({
        ...scope,
        year,
        name: NAME,
        icon: 'bi bi-box-arrow-up-right',
        section: 'top',
        type: 'item',
        parentId: group._id,
        featureKey: null,
        routerLink: null,
        url: URL,
        target: '_blank',
        isActive: true,
        sequence,
        createdAt: now,
        modifiedAt: now,
      });
      added++;
    }
  }

  console.log(
    dryRun ? 'Dry run — nothing written.' : `Added to ${added} menu(s). Now run DELETE xvi-fc/admin/cache/side-menu.`,
  );
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
