/**
 * Orphaned Upload Cleanup CLI
 *
 * Scans UPLOADS_DIR/images and UPLOADS_DIR/audio for uploaded files that are not
 * referenced by any film, film still, project, About profile, or track in SQLite.
 *
 * Usage:
 *   node server/cleanUploads.js [--dry-run] [--all]
 *   npm run clean-uploads -- [--dry-run] [--all]
 *
 * Flags:
 *   --dry-run   List orphaned files without deleting them from disk.
 *   --all       Set minAgeMs = 0 (clean up immediately, including files < 1 hour old).
 */
const path = require('path');
const fs = require('fs');

const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  require('dotenv').config({ path: envPath });
}

const { db, runMigrations, DB_PATH, closeDb } = require('./db');
const { UPLOADS_DIR } = require('./routes/upload');
const { pruneOrphanedUploads } = require('./mediaCleanup');

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const all = args.includes('--all');
  const minAgeMs = all ? 0 : 3600 * 1000;

  runMigrations();

  console.log(`=== Clean Orphaned Uploads ${dryRun ? '(DRY RUN) ' : ''}===`);
  console.log(`Database:    ${DB_PATH}`);
  console.log(`Uploads dir: ${UPLOADS_DIR}`);
  console.log(`Min age:     ${minAgeMs === 0 ? '0s (--all)' : `${Math.round(minAgeMs / 60000)}m`}\n`);

  const summary = pruneOrphanedUploads(db, { minAgeMs, dryRun, uploadsDir: UPLOADS_DIR });

  if (summary.deleted.length === 0) {
    console.log('No orphaned uploads found to remove.');
  } else {
    for (const relPath of summary.deleted) {
      console.log(`  ${dryRun ? '[WOULD DELETE]' : '[DELETED]'} ${relPath}`);
    }
  }

  console.log(
    `\nSummary: scanned=${summary.scanned}, ${dryRun ? 'would_delete' : 'deleted'}=${summary.deleted.length}, ` +
    `referenced=${summary.keptReferenced}, skipped_recent=${summary.skippedRecent}`
  );
}

try {
  main();
  closeDb();
  process.exit(0);
} catch (err) {
  console.error('Error cleaning uploads:', err);
  closeDb();
  process.exit(1);
}
