#!/usr/bin/env node
'use strict';

/**
 * ioesspie restore helper. It NEVER writes to the live database or live uploads.
 *
 *   extract <id|path> --dest DIR   Validate a set (deep), restore it into the EMPTY isolated directory DIR
 *                                  (DIR/portfolio.db and DIR/uploads/) and verify the result.
 *   plan <id|path>                 Compare the backup with the live database (read-only) and warn if the
 *                                  live data is newer than the backup (exit 3 in that case).
 *
 * Replacing production data is a deliberate manual procedure: see docs/BACKUP_GUIDE.md.
 * Options: --env-from FILE (optional; repeatable)  --require-env-from FILE (required; repeatable)
 * Exit codes: 0 ok, 1 failure, 2 usage, 3 live data is newer.
 */

const fs = require('fs');
const os = require('os');
const { parseArgs } = require('node:util');
const log = require('./lib/log');
const store = require('./lib/store');
const { loadConfig, loadEnvFiles } = require('./lib/config');
const { validateSet } = require('./lib/validate');
const { extractSet, planRestore } = require('./lib/restore');

const USAGE = `
ioesspie restore helper (never touches live data)

  extract <id|path> --dest DIR   Restore into a fresh, empty, isolated directory and verify it
  plan <id|path>                 Compare the backup with the live database (read-only)

Options: --env-from FILE (optional; repeatable)  --require-env-from FILE (required; repeatable)
Exit codes: 0 ok, 1 failure, 2 usage, 3 live data is newer than the backup
`;

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'env-from': { type: 'string', multiple: true },
      'require-env-from': { type: 'string', multiple: true },
      dest: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const [command, target] = positionals;
  if (!command || !target || values.help) { console.log(USAGE); return command ? 0 : 2; }
  const inherited = loadEnvFiles(values['require-env-from'] || [], process.env, { required: true });
  loadEnvFiles(values['env-from'] || [], process.env, { required: false, inherited });
  const cfg = loadConfig();
  const setDir = store.resolveSetArg(cfg, target);
  // Use OS tmp dir so concurrent backups' cleanTmp() never deletes active restore verification dirs.
  const tmpBase = os.tmpdir();

  if (command === 'extract') {
    if (!values.dest) { console.log(USAGE); return 2; }
    const r = await extractSet(cfg, setDir, values.dest, { tmpBase });
    for (const w of r.warnings) log.warn(w);
    if (!r.ok) {
      log.error('RESTORE TEST FAILED:');
      for (const p of r.problems) log.error(`  - ${p}`);
      return 1;
    }
    const m = r.manifest;
    log.info(`RESTORE VERIFIED  backup ${m.backup_id} (created ${m.created_at_utc})`);
    log.info(`  database: ${r.dbDest}  integrity_check=ok  tables=${Object.keys(m.database.tables).length}`);
    log.info(`  uploads : ${r.upDest}  files=${m.uploads.file_count} (all sizes and SHA-256 hashes match the manifest)`);
    log.info('  Table row counts: ' + Object.entries(m.database.tables).map(([t, n]) => `${t}=${n}`).join(', '));
    return 0;
  }

  if (command === 'plan') {
    const v = await validateSet(setDir, { deep: false, tmpBase });
    if (!v.valid) { log.error(`Backup set is NOT valid: ${v.errors.join('; ')}`); return 1; }
    const p = planRestore(cfg, v.manifest);
    console.log(`Backup           : ${p.backup_id}  created ${p.backup_created_at_utc}`);
    console.log(`Newest content   : backup ${p.backup_latest_content || 'n/a'}   live ${p.live_latest_content || 'n/a'}   (UTC, from created_at/updated_at columns)`);
    console.log(`Live DB integrity: ${p.live_integrity_ok ? 'ok' : `PROBLEM (${p.live_error || 'integrity_check failed'}; restoring may be exactly what you need)`}`);
    console.log('table'.padEnd(16) + 'backup'.padStart(8) + 'live'.padStart(8) + 'live-backup'.padStart(13));
    for (const r of p.rows) console.log(r.table.padEnd(16) + String(r.backup ?? '-').padStart(8) + String(r.live ?? '-').padStart(8) + String(r.delta === null ? '-' : (r.delta > 0 ? `+${r.delta}` : r.delta)).padStart(13));
    if (p.liveIsNewer) {
      console.log('\nWARNING: the LIVE database contains newer content or more rows than this backup.');
      console.log('Restoring it would DISCARD those changes. Do not continue unless that is intended.');
      return 3;
    }
    console.log('\nOK: the live database does not appear to contain anything newer than this backup.');
    return 0;
  }
  console.log(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    if (err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') { log.error(err.message); process.exit(2); }
    log.error(`RESTORE HELPER FAILED: ${err.message}`);
    process.exit(1);
  }
);
