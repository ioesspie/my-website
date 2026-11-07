'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const fmt = require('./format');
const { sha256File } = require('./fsutil');
const { inspectDatabase } = require('./sqlite');
const { verifyArchive } = require('./uploads');

/**
 * Establish whether a backup set directory is a complete, internally consistent, uncorrupted set.
 * Read-only: never modifies the set. Never throws; returns { valid, id, errors, warnings, manifest }.
 *
 * Standard checks : file list, manifest, SHA256SUMS, component checksums/sizes, SQLite integrity_check,
 *                   expected tables + row counts + schema fingerprint, gzip/tar integrity and listing.
 * Deep (deep:true): additionally extracts the uploads archive into a scratch directory and compares
 *                   every file's size and SHA-256 with the manifest inventory.
 */
async function validateSet(setDir, { deep = false, tmpBase = os.tmpdir() } = {}) {
  const errors = [];
  const warnings = [];
  const result = (manifest) => ({ valid: errors.length === 0, id: manifest ? manifest.backup_id : path.basename(setDir), errors, warnings, manifest: manifest || null });

  try {
    if (!fs.existsSync(setDir) || !fs.statSync(setDir).isDirectory()) {
      errors.push(`not a directory: ${setDir}`);
      return result(null);
    }

    // 1. exactly the expected files
    const expected = Object.values(fmt.FILES);
    const present = fs.readdirSync(setDir);
    for (const f of expected) if (!present.includes(f)) errors.push(`missing file: ${f}`);
    for (const f of present) if (!expected.includes(f)) errors.push(`unexpected file in backup set: ${f}`);
    if (errors.length) return result(null);

    // 2. manifest
    let manifest;
    try {
      manifest = fmt.readManifest(setDir);
    } catch (e) {
      errors.push(`manifest.json unreadable: ${e.message}`);
      return result(null);
    }
    const shapeErrors = fmt.checkManifestShape(manifest);
    if (shapeErrors.length) { errors.push(...shapeErrors); return result(null); }

    const dirName = path.basename(path.resolve(setDir)).replace(/\.partial$/, '');
    if (fmt.ID_RE.test(dirName) && dirName !== manifest.backup_id) {
      errors.push(`directory name ${dirName} does not match manifest backup_id ${manifest.backup_id} (mixed-up set?)`);
    } else if (!fmt.ID_RE.test(dirName)) {
      warnings.push(`directory name "${dirName}" is not a backup id; trusting manifest backup_id ${manifest.backup_id}`);
    }

    // 3. checksums of every component (SHA256SUMS and manifest must both agree with the real bytes)
    let sums;
    try {
      sums = fmt.parseChecksums(fs.readFileSync(path.join(setDir, fmt.FILES.checksums), 'utf8'));
    } catch (e) {
      errors.push(`SHA256SUMS unreadable: ${e.message}`);
      return result(manifest);
    }
    const actual = {};
    for (const name of [fmt.FILES.manifest, fmt.FILES.database, fmt.FILES.uploads]) {
      actual[name] = await sha256File(path.join(setDir, name));
      if (sums.get(name) !== actual[name]) errors.push(`checksum mismatch (SHA256SUMS): ${name}`);
    }
    if (sums.size !== 3) errors.push('SHA256SUMS must list exactly manifest.json, portfolio.db and uploads.tar.gz');
    if (manifest.database.sha256 !== actual[fmt.FILES.database]) errors.push('checksum mismatch (manifest): portfolio.db');
    if (manifest.uploads.sha256 !== actual[fmt.FILES.uploads]) errors.push('checksum mismatch (manifest): uploads.tar.gz');
    if (fs.statSync(path.join(setDir, fmt.FILES.database)).size !== manifest.database.size) errors.push('size mismatch: portfolio.db');
    if (fs.statSync(path.join(setDir, fmt.FILES.uploads)).size !== manifest.uploads.size) errors.push('size mismatch: uploads.tar.gz');

    // 4. database (only worth opening if the bytes are the ones we recorded)
    if (!errors.some((e) => /portfolio\.db/.test(e))) {
      try {
        const info = inspectDatabase(path.join(setDir, fmt.FILES.database));
        if (!info.integrityOk) errors.push(`SQLite integrity_check failed: ${info.integrity.slice(0, 3).join('; ')}`);
        const missing = fmt.EXPECTED_TABLES.filter((t) => !info.tables.includes(t));
        if (missing.length) errors.push(`database is missing expected table(s): ${missing.join(', ')}`);
        for (const [t, n] of Object.entries(manifest.database.tables)) {
          if (info.counts[t] !== n) errors.push(`row count differs from manifest in table ${t} (${info.counts[t]} != ${n})`);
        }
        if (JSON.stringify(Object.keys(info.counts).sort()) !== JSON.stringify(Object.keys(manifest.database.tables).sort())) {
          errors.push('table list differs from manifest');
        }
        if (manifest.database.schema_sha256 && manifest.database.schema_sha256 !== info.schemaSha256) errors.push('schema fingerprint differs from manifest');
        if (info.fkViolations > 0) warnings.push(`database has ${info.fkViolations} foreign-key violation(s) (also present in the source data)`);
      } catch (e) {
        errors.push(`database cannot be opened/read: ${e.message}`);
      }
    }

    // 5. uploads archive
    if (!errors.some((e) => /uploads\.tar\.gz/.test(e))) {
      const r = await verifyArchive(path.join(setDir, fmt.FILES.uploads), manifest.uploads, { deep, tmpBase });
      errors.push(...r.errors.map((e) => `uploads: ${e}`));
      warnings.push(...r.warnings.map((w) => `uploads: ${w}`));
    }

    return result(manifest);
  } catch (e) {
    errors.push(`validation crashed: ${e.message}`);
    return result(null);
  }
}

module.exports = { validateSet };
