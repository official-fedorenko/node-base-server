import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite } from '../core/db/sqlite.js';
import { runMigrations, listMigrations, MigrationError } from '../core/db/migrate.js';
import { openDatabases } from '../core/db/index.js';
import { loadConfig } from '../config.js';

function setup(files) {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-mig-'));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('applied in ascending order, a repeated run does nothing', async () => {
  const { dir, done } = setup({
    '002_b.sql': 'CREATE TABLE b (id INTEGER)',
    '001_a.sql': 'CREATE TABLE a (id INTEGER)',
    'readme.txt': 'not a migration',
  });
  const db = openSqlite(':memory:');
  assert.deepEqual(await runMigrations(db, { module: 'core', dir }), ['001_a.sql', '002_b.sql']);
  assert.deepEqual(await runMigrations(db, { module: 'core', dir }), []);
  assert.equal((await db.all('SELECT * FROM schema_migrations')).length, 2);
  await db.close();
  done();
});

test('new files add to the already applied ones', async () => {
  const { dir, done } = setup({ '001_a.sql': 'CREATE TABLE a (id INTEGER)' });
  const db = openSqlite(':memory:');
  await runMigrations(db, { module: 'm', dir });
  writeFileSync(join(dir, '002_b.sql'), 'CREATE TABLE b (id INTEGER)');
  assert.deepEqual(await runMigrations(db, { module: 'm', dir }), ['002_b.sql']);
  await db.close();
  done();
});

test('error: the migration rolls back entirely, earlier ones stay, no record is written', async () => {
  const { dir, done } = setup({
    '001_a.sql': 'CREATE TABLE a (id INTEGER)',
    '002_bad.sql': 'CREATE TABLE b (id INTEGER); INSERT INTO no_such_table VALUES (1);',
  });
  const db = openSqlite(':memory:');
  await assert.rejects(runMigrations(db, { module: 'm', dir }), (e) => e instanceof MigrationError && e.file === '002_bad.sql');
  assert.deepEqual((await db.all('SELECT version FROM schema_migrations')).map((r) => r.version), [1]);
  assert.equal(await db.get("SELECT name FROM sqlite_master WHERE name = 'b'"), undefined); // CREATE was rolled back
  await db.close();
  done();
});

test('modules do not interfere with each other: versions carry the module prefix', async () => {
  const one = setup({ '001_a.sql': 'CREATE TABLE a1 (id INTEGER)' });
  const two = setup({ '001_a.sql': 'CREATE TABLE a2 (id INTEGER)' });
  const db = openSqlite(':memory:');
  await runMigrations(db, { module: 'one', dir: one.dir });
  await runMigrations(db, { module: 'two', dir: two.dir });
  assert.equal((await db.all('SELECT * FROM schema_migrations')).length, 2);
  await db.close();
  one.done(); two.done();
});

test('bad names: a file not matching the pattern, duplicate numbers, module name; no folder means empty', async () => {
  const bad = setup({ 'create.sql': 'x' });
  await assert.rejects(listMigrations(bad.dir), /does not match the 001_name\.sql pattern/);
  bad.done();
  const dup = setup({ '001_a.sql': 'x', '001_b.sql': 'y' });
  await assert.rejects(listMigrations(dup.dir), /number 1 /);
  dup.done();
  const db = openSqlite(':memory:');
  await assert.rejects(runMigrations(db, { module: 'Bad Name', dir: '.' }), /module name/);
  assert.deepEqual(await runMigrations(db, { module: 'm', dir: join(tmpdir(), 'no-such-folder') }), []);
  await db.close();
});

test('openDatabases: creates data/, applies core migrations, a repeated run is safe', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nbs-open-'));
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1' } });
  const first = await openDatabases(config);
  for (const table of ['sessions', 'modules', 'audit_log', 'settings']) {
    assert.ok(await first.sqlite.get('SELECT name FROM sqlite_master WHERE type = ? AND name = ?', ['table', table]), table);
  }
  assert.equal(first.pg, undefined);
  await first.close();
  const second = await openDatabases(config);
  assert.equal((await second.sqlite.get("SELECT COUNT(*) AS n FROM schema_migrations WHERE module = 'core'")).n, 1);
  await second.close();
  rmSync(root, { recursive: true, force: true });
});

test('race of two processes: a stale list of applied migrations does not cause a repeated migration', async () => {
  const { dir, done } = setup({ '001_a.sql': 'CREATE TABLE z (id INTEGER)' });
  const dbDir = mkdtempSync(join(tmpdir(), 'nbs-race-'));
  const file = join(dbDir, 'db.sqlite');
  const first = openSqlite(file);
  const second = openSqlite(file);
  await runMigrations(first, { module: 'm', dir });
  // The "second process" read the list of applied migrations before the first one finished: feed it an empty one.
  const stale = { ...second, all: (sql, p) => (sql.includes('FROM schema_migrations') ? Promise.resolve([]) : second.all(sql, p)) };
  assert.deepEqual(await runMigrations(stale, { module: 'm', dir }), []);
  await first.close();
  await second.close();
  rmSync(dbDir, { recursive: true, force: true });
  done();
});
