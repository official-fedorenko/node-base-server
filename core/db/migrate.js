// Migration runner: numbered SQL files 001_name.sql, applied in ascending order of numbers.
// The runner creates the versions table itself, separately in each database; records carry the module prefix.
//
// Rules for SQL files (each runs inside a transaction):
// - no PRAGMA foreign_keys (silently has no effect inside a transaction) and no VACUUM;
// - when rebuilding a table with foreign keys, start the file with PRAGMA defer_foreign_keys = ON;
// - a migration numbered lower than already applied ones that appears later (branch merge) is applied too.
// There are no checksums: editing an already applied migration goes unnoticed, change the schema with a new file.
// For Postgres, pg_advisory_xact_lock is used instead of BEGIN IMMEDIATE.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const PG_LOCK_KEY = 7_312_845_001; // arbitrary numeric key for the migration lock
const FILE_RE = /^(\d{3,6})_[a-z0-9][a-z0-9_-]*\.sql$/i;
const MODULE_RE = /^[a-z][a-z0-9-]*$/;

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  module TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  applied_at BIGINT NOT NULL,
  PRIMARY KEY (module, version)
)`;

export class MigrationError extends Error {
  constructor(module, file, cause) {
    super(`Migration ${module}/${file}:${cause?.message ?? cause}`, { cause });
    this.name = 'MigrationError';
    this.module = module;
    this.file = file;
  }
}

/** Migrations in a folder: [{ version, name, file }], sorted. No folder means an empty list. */
export async function listMigrations(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  }
  const list = [];
  for (const file of names.sort()) {
    const m = FILE_RE.exec(file);
    if (!m) {
      if (file.toLowerCase().endsWith('.sql')) throw new Error(`Migration file "${file}" does not match the 001_name.sql pattern`);
      continue; // skip unrelated files
    }
    const version = Number(m[1]);
    if (list.some((x) => x.version === version)) throw new Error(`Two migration files with number ${version} in ${dir}`);
    list.push({ version, name: file, file });
  }
  return list.sort((a, b) => a.version - b.version);
}

/**
 * Applies the module's new migrations to the database. Each migration and its record go in one transaction.
 * Returns the list of applied names. On error throws MigrationError; earlier migrations stay applied.
 */
export async function runMigrations(db, { module, dir }) {
  if (!MODULE_RE.test(module)) throw new Error(`Bad module name for migrations: "${module}"`);
  const pg = db.dialect === 'pg';
  const ph = (n) => (pg ? `$${n}` : '?');
  // Postgres: several processes may migrate at once; a transactional advisory lock puts them in line.
  // A long migration (index, data move) must not fail on the pool's shared statement_timeout.
  const lock = async (tx) => { if (!pg) return; await tx.run(`SELECT pg_advisory_xact_lock(${PG_LOCK_KEY})`); await tx.exec('SET LOCAL statement_timeout = 0'); };
  if (pg) await db.tx(async (tx) => { await lock(tx); await tx.exec(CREATE_TABLE); });
  else await db.exec(CREATE_TABLE);
  const done = new Set((await db.all(`SELECT version FROM schema_migrations WHERE module = ${ph(1)}`, [module])).map((r) => Number(r.version)));
  const applied = [];
  for (const m of await listMigrations(dir)) {
    if (done.has(m.version)) continue;
    const sql = await readFile(join(dir, m.file), 'utf8');
    try {
      const ran = await db.tx(async (tx) => {
        await lock(tx);
        // Another process may have applied this migration while we read the list: recheck under the write lock.
        const exists = await tx.get(`SELECT 1 AS x FROM schema_migrations WHERE module = ${ph(1)} AND version = ${ph(2)}`, [module, m.version]);
        if (exists) return false;
        await tx.exec(sql);
        await tx.run(
          `INSERT INTO schema_migrations (module, version, name, applied_at) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)})`,
          [module, m.version, m.name, Date.now()],
        );
        return true;
      });
      if (!ran) continue;
    } catch (err) {
      throw new MigrationError(module, m.file, err);
    }
    applied.push(m.name);
  }
  return applied;
}
