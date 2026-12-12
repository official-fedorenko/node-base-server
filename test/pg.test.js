import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPg, redactUrl } from '../core/db/pg.js';
import { openDatabases } from '../core/db/index.js';
import { runMigrations } from '../core/db/migrate.js';
import { loadConfig, ConfigError } from '../config.js';
import { main } from '../core/setup/index.js';
import { PassThrough } from 'node:stream';
import { cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const URL_OK = 'postgres://user:hunter2@localhost:5432/app';
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A stand-in for the pg package: records queries, responses come from handler(sql, params). */
function fakePg(handler = () => ({ rows: [], rowCount: 0 })) {
  const log = { queries: [], released: [], ended: 0, pools: [] };
  class Client {
    on(event, fn) { log.clientHandlers = { ...log.clientHandlers, [event]: fn }; }
    off(event) { log.clientOff = event; }
    async query(sql, params) { log.queries.push({ via: 'client', sql, params }); return handler(sql, params, 'client'); }
    release(arg) { log.released.push(arg); }
  }
  class Pool {
    constructor(opts) { this.opts = opts; this.handlers = {}; log.pools.push(this); }
    on(event, fn) { this.handlers[event] = fn; }
    async query(sql, params) { log.queries.push({ via: 'pool', sql, params }); return handler(sql, params, 'pool'); }
    async connect() { return new Client(); }
    async end() { log.ended++; }
  }
  return { module: { Pool }, log };
}

test('redactUrl hides the password and the user name', () => {
  assert.equal(redactUrl(URL_OK).includes('hunter2'), false);
  assert.equal(redactUrl('garbage'), '[postgres url]');
});

test('PG_URL: validation in the config', () => {
  const cfg = (PG_URL) => loadConfig({ root: 'x', file: null, env: { PORT: '3000', PG_URL } });
  assert.equal(cfg(URL_OK).pgUrl, URL_OK);
  assert.equal(cfg('postgresql://h/db').pgUrl, 'postgresql://h/db');
  assert.equal(cfg('').pgUrl, '');
  for (const bad of ['mysql://h/db', 'http://h', 'postgres://', 'postgres://h /db']) assert.throws(() => cfg(bad), ConfigError, bad);
});

test('pg: run, get, all, exec; lastId only from RETURNING id', async () => {
  const { module, log } = fakePg((sql) => (/RETURNING id/i.test(sql) ? { rows: [{ id: '42' }], rowCount: 1 } : /SELECT x/.test(sql) ? { rows: [{ x: 1 }, { x: 2 }], rowCount: 2 } : { rows: [], rowCount: 3 }));
  const db = await openPg(URL_OK, { pgModule: module });
  assert.equal(db.dialect, 'pg');
  assert.deepEqual(await db.run('INSERT INTO t (a) VALUES ($1) RETURNING id', ['a']), { changes: 1, lastId: 42 });
  assert.deepEqual(await db.run('UPDATE t SET a = $1', ['b']), { changes: 3, lastId: null });
  assert.deepEqual(await db.get('SELECT x FROM t'), { x: 1 });
  assert.deepEqual(await db.all('SELECT x FROM t'), [{ x: 1 }, { x: 2 }]);
  assert.equal(await db.get('SELECT 1'), undefined);
  await db.exec('CREATE TABLE a (x); CREATE TABLE b (y);');
  assert.equal(log.queries.at(-1).params, undefined, 'exec without parameters: simple protocol, several statements');
  assert.equal(log.pools[0].opts.connectionString, URL_OK);
  await db.close();
  await db.close();
  assert.equal(log.ended, 1);
  await assert.rejects(db.get('SELECT 1'), /closed/);
});

test('pg: invalid parameters are rejected before the query', async () => {
  const { module, log } = fakePg();
  const db = await openPg(URL_OK, { pgModule: module });
  const before = log.queries.length;
  for (const bad of [[undefined], [{}], [[1]], [() => 1]]) await assert.rejects(db.run('SELECT $1', bad), TypeError);
  await assert.rejects(db.run('SELECT $1', 'x'), TypeError);
  assert.equal(log.queries.length, before);
  await db.run('SELECT $1, $2, $3, $4, $5', [null, 1, 'a', true, new Date()]);
  await db.close();
});

test('pg: a transaction commits, rolls back, the tx object is unavailable after the end', async () => {
  const { module, log } = fakePg();
  const db = await openPg(URL_OK, { pgModule: module });
  let leaked;
  const r = await db.tx(async (tx) => { leaked = tx; await tx.run('INSERT INTO t VALUES ($1)', [1]); return 'ok'; });
  assert.equal(r, 'ok');
  assert.deepEqual(log.queries.filter((q) => q.via === 'client').map((q) => q.sql), ['BEGIN', 'INSERT INTO t VALUES ($1)', 'COMMIT']);
  assert.throws(() => leaked.run('SELECT 1'), /after the transaction finished/);

  log.queries.length = 0;
  await assert.rejects(db.tx(async (tx) => { await tx.run('INSERT INTO t VALUES (1)'); throw new Error('failure'); }), /failure/);
  assert.deepEqual(log.queries.map((q) => q.sql), ['BEGIN', 'INSERT INTO t VALUES (1)', 'ROLLBACK']);
  assert.deepEqual(log.released, [undefined, undefined], 'connections returned to the pool');
  await db.close();
});

test('pg: if ROLLBACK fails, the connection is destroyed rather than returned to the pool', async () => {
  const { module, log } = fakePg((sql) => { if (sql === 'ROLLBACK') throw new Error('dropped'); return { rows: [], rowCount: 0 }; });
  const db = await openPg(URL_OK, { pgModule: module });
  await assert.rejects(db.tx(async () => { throw new Error('failure'); }), /failure/);
  assert.deepEqual(log.released, [true]);
  await db.close();
});

test('pg: a pool connection error is logged and does not crash the process; an unreachable server gives a clear error without the password', async () => {
  const errors = [];
  const { module, log } = fakePg();
  await openPg(URL_OK, { pgModule: module, log: { error: (m) => errors.push(m) } });
  log.pools[0].handlers.error(new Error('idle client died'));
  assert.match(errors[0], /idle client died/);

  const down = fakePg(() => { throw new Error('ECONNREFUSED'); });
  await assert.rejects(openPg(URL_OK, { pgModule: down.module }), (e) => /Could not connect/.test(e.message) && !e.message.includes('hunter2') && /ECONNREFUSED/.test(e.message));
  assert.equal(down.log.ended, 1, 'the pool is closed after the failure');
});

test('pg: a clear hint when the package is not installed', async () => {
  await assert.rejects(openPg(URL_OK), /The pg package is not installed|ECONN|Could not connect/);
});

test('Postgres migrations take an advisory lock and use $1', async () => {
  const applied = new Set();
  const { module, log } = fakePg((sql, params) => {
    if (/SELECT version FROM schema_migrations/.test(sql)) return { rows: [...applied].map((v) => ({ version: v })), rowCount: applied.size };
    if (/SELECT 1 AS x FROM schema_migrations/.test(sql)) return { rows: [], rowCount: 0 };
    if (/INSERT INTO schema_migrations/.test(sql)) applied.add(params[1]);
    return { rows: [], rowCount: 0 };
  });
  const db = await openPg(URL_OK, { pgModule: module });
  const dir = mkdtempSync(join(tmpdir(), 'nbs-pgmig-'));
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(dir, 'migrations'), { recursive: true });
    writeFileSync(join(dir, 'migrations', '001_init.sql'), 'CREATE TABLE m_item (id SERIAL PRIMARY KEY);');
    const done = await runMigrations(db, { module: 'm', dir: join(dir, 'migrations') });
    assert.deepEqual(done, ['001_init.sql']);
    const sqls = log.queries.map((q) => q.sql);
    assert.ok(sqls.some((s) => /pg_advisory_xact_lock/.test(s)), 'the lock was taken');
    const lockIdx = sqls.findIndex((s) => /pg_advisory_xact_lock/.test(s));
    assert.ok(lockIdx < sqls.findIndex((s) => /CREATE TABLE m_item/.test(s)), 'the lock comes before the migration itself');
    assert.ok(sqls.some((s) => /module = \$1 AND version = \$2/.test(s)));
    assert.deepEqual(await runMigrations(db, { module: 'm', dir: join(dir, 'migrations') }), [], 'a repeat applies nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await db.close();
  }
});

test('openDatabases: with PG_URL connects db.pg, closes both databases; a Postgres failure closes SQLite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nbs-pgdb-'));
  try {
    const { module, log } = fakePg();
    const config = loadConfig({ root, file: null, env: { PORT: '3000', PG_URL: URL_OK } });
    const db = await openDatabases(config, { info() {}, error() {} }, { pgModule: module });
    assert.ok(db.pg && db.sqlite);
    await db.close();
    assert.equal(log.ended, 1);

    const down = fakePg(() => { throw new Error('no connection'); });
    await assert.rejects(openDatabases(config, { info() {}, error() {} }, { pgModule: down.module }), /Could not connect/);

    const noPg = loadConfig({ root, file: null, env: { PORT: '3000' } });
    const plain = await openDatabases(noPg, { info() {} });
    assert.equal(plain.pg, undefined);
    await plain.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wizard: PG_URL from a flag installs pg and connects; the password does not reach the output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nbs-pgwiz-'));
  try {
    cpSync(join(REPO, '.env.example'), join(root, '.env.example'));
    cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
    const { module } = fakePg();
    const added = [];
    const out = [];
    const stdout = { write: (s) => { out.push(String(s)); return true; } };
    const deps = { pgModule: module, npm: { add: async (dir, spec) => { added.push(spec); } } };
    const code = await main(['--yes', `--pg-url=${URL_OK}`, '--port=8085'], { root, env: {}, stdin: new PassThrough(), stdout, deps });
    assert.equal(code, 0, out.join(''));
    assert.deepEqual(added, ['pg@8']);
    assert.equal(out.join('').includes('hunter2'), false);
    assert.equal(existsSync(join(root, '.env')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pg: a connection error in the middle of a transaction does not crash the process and does not return the connection to the pool', async () => {
  const errors = [];
  const { module, log } = fakePg();
  const db = await openPg(URL_OK, { pgModule: module, log: { error: (m) => errors.push(m) } });
  await db.tx(async () => { log.clientHandlers.error(new Error('connection lost')); });
  assert.match(errors[0], /connection lost/);
  assert.deepEqual(log.released, [true]);
  assert.equal(log.clientOff, 'error', 'the listener was removed');
  await db.close();
});

test('Postgres migrations reset statement_timeout inside the transaction', async () => {
  const { module, log } = fakePg((sql) => ({ rows: [], rowCount: 0 }));
  const db = await openPg(URL_OK, { pgModule: module });
  const dir = mkdtempSync(join(tmpdir(), 'nbs-pgto-'));
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, '001_a.sql'), 'SELECT 1;');
    await runMigrations(db, { module: 'm', dir });
    assert.ok(log.queries.some((q) => q.sql === 'SET LOCAL statement_timeout = 0'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await db.close();
  }
});
