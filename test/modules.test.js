import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite } from '../core/db/sqlite.js';
import { createRouter } from '../core/router.js';
import { runMigrations } from '../core/db/migrate.js';
import { validateManifest, readManifests, loadModules, setModuleEnabled, ManifestError } from '../core/modules.js';

const CORE_SQL = join(import.meta.dirname, '..', 'core', 'migrations', 'sqlite');
const OK_ENTRY = 'export default async function register(app) { app.router.get("/m-" + app.moduleName, (req, res) => res.end("ok")); }';

/** Creates a modules/ folder from a description { name: { manifest, files } }. */
function makeModules(spec) {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-mods-'));
  for (const [name, def] of Object.entries(spec)) {
    const mdir = join(dir, name);
    mkdirSync(mdir, { recursive: true });
    const manifest = def.manifest === undefined
      ? { name, version: '1.0.0', core: '>=0.1.0 <1.0.0', entry: 'index.mjs' }
      : def.manifest;
    if (manifest !== null) writeFileSync(join(mdir, 'module.json'), typeof manifest === 'string' ? manifest : JSON.stringify({ entry: 'index.mjs', ...manifest }));
    writeFileSync(join(mdir, 'index.mjs'), def.entry ?? OK_ENTRY);
    for (const [file, text] of Object.entries(def.files ?? {})) {
      mkdirSync(join(mdir, file, '..'), { recursive: true });
      writeFileSync(join(mdir, file), text);
    }
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function makeApp() {
  const sqlite = openSqlite(':memory:');
  await runMigrations(sqlite, { module: 'core', dir: CORE_SQL });
  const lines = [];
  const log = { debug() {}, info: (m) => lines.push(m), warn() {}, error: (m) => lines.push(m) };
  const hooks = [];
  const app = { db: { sqlite }, router: createRouter(), log, hooks, setUserLoader: (f) => { app.userLoader = f; }, onShutdown: (f) => { hooks.push(f); } };
  return { app, sqlite, lines };
}

const manifest = (over) => ({ name: 'm', version: '1.0.0', core: '^0.1.0', ...over });

test('validateManifest: a good manifest gets defaults and is frozen', () => {
  const m = validateManifest(manifest(), 'm');
  assert.deepEqual([m.db, m.entry, m.requires, m.npm, m.commands], [['sqlite'], 'index.js', {}, {}, {}]);
  assert.throws(() => { m.name = 'x'; }, TypeError);
});

test('validateManifest: all problems are collected at once', () => {
  assert.throws(
    () => validateManifest({ name: 'Bad', version: '1.0', core: 'x', db: ['mysql'], requires: { m: '^1.0.0' }, foo: 1, entry: '../x.js' }, 'bad'),
    (e) => e instanceof ManifestError && e.problems.length >= 6,
  );
  assert.throws(() => validateManifest([], 'm'), ManifestError);
  assert.throws(() => validateManifest(manifest({ name: 'other' }), 'm'), /does not match the folder/);
});

test('validateManifest: paths only inside the module', () => {
  for (const bad of ['../x.js', '/etc/x.js', 'C:/x.js', 'a\\b.js', 'a/../b.js', 'x.txt', '', './x.js', 'a//b.js']) {
    assert.throws(() => validateManifest(manifest({ entry: bad }), 'm'), ManifestError, bad);
    assert.throws(() => validateManifest(manifest({ setup: bad }), 'm'), ManifestError, bad);
    assert.throws(() => validateManifest(manifest({ commands: { passwd: bad } }), 'm'), ManifestError, bad);
  }
  assert.equal(validateManifest(manifest({ entry: 'src/main.mjs', setup: 'cli/setup.js', commands: { passwd: 'cli/passwd.js' } }), 'm').entry, 'src/main.mjs');
});

test('validateManifest: npm accepts only version ranges, no git, URL, file:, aliases', () => {
  assert.equal(validateManifest(manifest({ npm: { 'some-pkg': '^2.0.0', '@scope/p': '>=1.0.0 <2' } }), 'm').npm['some-pkg'], '^2.0.0');
  for (const bad of ['latest', 'next', 'github:user/repo', 'git+https://x/y.git', 'file:../x', 'https://x/y.tgz', 'npm:other@1', '--registry=x', '']) {
    assert.throws(() => validateManifest(manifest({ npm: { pkg: bad } }), 'm'), ManifestError, bad);
  }
  assert.throws(() => validateManifest(manifest({ npm: { '../evil': '1.0.0' } }), 'm'), ManifestError);
});

test('readManifests: bad modules go to errors, good ones are read', async () => {
  const { dir, done } = makeModules({
    good: {},
    nojson: { manifest: null },
    broken: { manifest: '{oops' },
    'Bad_Name': {},
  });
  mkdirSync(join(dir, '.hidden'));
  const { manifests, errors } = await readManifests(dir);
  assert.deepEqual([...manifests.keys()], ['good']);
  assert.deepEqual(errors.map((e) => e.name).sort(), ['Bad_Name', 'broken', 'nojson']);
  assert.deepEqual((await readManifests(join(dir, 'missing'))).errors, []);
  done();
});

test('loadModules: loads, registers routes, fills the modules table', async () => {
  const { dir, done } = makeModules({ alpha: {}, beta: {} });
  const { app, sqlite } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['alpha', 'beta']);
  assert.equal(app.router.match('GET', '/m-alpha').found, true);
  assert.equal(app.modules, r);
  const rows = await sqlite.all('SELECT name, enabled, version FROM modules ORDER BY name');
  assert.deepEqual(rows.map((x) => [x.name, x.enabled, x.version]), [['alpha', 1, '1.0.0'], ['beta', 1, '1.0.0']]);
  done();
});

test('loadModules: a prerelease core version is compared by its release number; garbage is a clear error', async () => {
  const { dir, done } = makeModules({ alpha: {} });
  const { app } = await makeApp();
  assert.deepEqual((await loadModules(app, { dir, coreVersion: '0.1.0-beta.2+build5' })).loaded, ['alpha']);
  await assert.rejects(loadModules((await makeApp()).app, { dir, coreVersion: 'next' }), /Invalid version/);
  done();
});

test('loadModules: a disabled module is not loaded, the version in the table is updated', async () => {
  const { dir, done } = makeModules({ alpha: {} });
  const { app, sqlite } = await makeApp();
  await sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 0, ?, ?)', ['alpha', '0.0.1', 1]);
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, []);
  assert.deepEqual(r.skipped, [{ name: 'alpha', reason: 'disabled' }]);
  assert.equal((await sqlite.get('SELECT version, enabled FROM modules')).version, '1.0.0');
  assert.equal((await sqlite.get('SELECT enabled FROM modules')).enabled, 0);
  done();
});

test('loadModules: dependencies before dependents, a missing dependency or wrong version skips the module', async () => {
  const order = [];
  const track = (n) => `globalThis.__order?.push('${n}'); ${OK_ENTRY}`;
  globalThis.__order = order;
  const { dir, done } = makeModules({
    zeta: { manifest: { name: 'zeta', version: '1.0.0', core: '^0.1.0' }, entry: track('zeta') },
    app1: { manifest: { name: 'app1', version: '1.0.0', core: '^0.1.0', requires: { zeta: '^1.0.0' } }, entry: track('app1') },
    old: { manifest: { name: 'old', version: '1.0.0', core: '^0.1.0', requires: { zeta: '^2.0.0' } } },
    lonely: { manifest: { name: 'lonely', version: '1.0.0', core: '^0.1.0', requires: { ghost: '^1.0.0' } } },
    chain: { manifest: { name: 'chain', version: '1.0.0', core: '^0.1.0', requires: { lonely: '^1.0.0' } } },
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(order, ['zeta', 'app1']);
  assert.deepEqual(r.loaded, ['app1', 'zeta'].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.name, s.reason]));
  assert.match(reasons.old, /version 1\.0\.0 does not fit/);
  assert.match(reasons.lonely, /not installed/);
  assert.match(reasons.chain, /not loaded/);
  delete globalThis.__order;
  done();
});

test('loadModules: a diamond of dependencies loads the shared base once, first', async () => {
  const order = [];
  globalThis.__order = order;
  const track = (n) => `globalThis.__order?.push('${n}'); ${OK_ENTRY}`;
  const m = (name, requires) => ({ manifest: { name, version: '1.0.0', core: '^0.1.0', requires }, entry: track(name) });
  const { dir, done } = makeModules({
    top: m('top', { left: '^1.0.0', right: '^1.0.0' }),
    left: m('left', { base: '^1.0.0' }),
    right: m('right', { base: '^1.0.0' }),
    base: m('base', {}),
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(order, ['base', 'left', 'right', 'top']);
  assert.deepEqual(r.loaded, order);
  delete globalThis.__order;
  done();
});

test('loadModules: a circular dependency skips the cycle members', async () => {
  const { dir, done } = makeModules({
    a: { manifest: { name: 'a', version: '1.0.0', core: '^0.1.0', requires: { b: '^1.0.0' } } },
    b: { manifest: { name: 'b', version: '1.0.0', core: '^0.1.0', requires: { a: '^1.0.0' } } },
    c: {},
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['c']);
  assert.deepEqual(r.skipped.map((s) => s.reason), ['circular dependency', 'circular dependency']);
  done();
});

test('loadModules: core version, Postgres', async () => {
  const { dir, done } = makeModules({
    newer: { manifest: { name: 'newer', version: '1.0.0', core: '>=0.2.0' } },
    pgonly: { manifest: { name: 'pgonly', version: '1.0.0', core: '^0.1.0', db: ['pg'] } },
    both: { manifest: { name: 'both', version: '1.0.0', core: '^0.1.0', db: ['sqlite', 'pg'] } },
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['both']);
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.name, s.reason]));
  assert.match(reasons.newer, /requires core/);
  assert.match(reasons.pgonly, /Postgres/);
  done();
});

test('loadModules: a register or migration error skips the module, the rest work, no routes are left behind', async () => {
  const { dir, done } = makeModules({
    thrower: { entry: 'export default async function () { throw new Error("broke"); }' },
    halfway: { entry: 'export default function (app) { app.router.get("/half", () => {}); app.router.get("/half", () => {}); }' },
    nofn: { entry: 'export const x = 1;' },
    badsql: { files: { 'migrations/sqlite/001_x.sql': 'CREATE TABLE ok_t (a); INSERT INTO no_such_table VALUES (1);' } },
    fine: {},
  });
  const { app, sqlite } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['fine']);
  assert.equal(r.skipped.length, 4);
  assert.match(r.skipped.find((s) => s.name === 'thrower').reason, /broke/);
  assert.match(r.skipped.find((s) => s.name === 'nofn').reason, /register/);
  assert.equal(app.router.match('GET', '/half').found, false); // the temporary list is rolled back
  assert.equal(await sqlite.get("SELECT name FROM sqlite_master WHERE name = 'ok_t'"), undefined);
  done();
});

test('loadModules: module migrations are applied to the database', async () => {
  const { dir, done } = makeModules({ notes: { files: { 'migrations/sqlite/001_notes.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)' } } });
  const { app, sqlite } = await makeApp();
  await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.ok(await sqlite.get("SELECT name FROM sqlite_master WHERE name = 'notes'"));
  assert.equal((await sqlite.get("SELECT COUNT(*) AS n FROM schema_migrations WHERE module = 'notes'")).n, 1);
  done();
});

test('setModuleEnabled: dependents block disabling, disabled dependencies block enabling', async () => {
  const { dir, done } = makeModules({
    auth: {},
    admin: { manifest: { name: 'admin', version: '1.0.0', core: '^0.1.0', requires: { auth: '^1.0.0' } } },
  });
  const { app, sqlite } = await makeApp();
  const { manifests } = await loadModules(app, { dir, coreVersion: '0.1.0' });
  await assert.rejects(setModuleEnabled(sqlite, manifests, 'auth', false), /admin depend on it/);
  await setModuleEnabled(sqlite, manifests, 'admin', false);
  await setModuleEnabled(sqlite, manifests, 'auth', false);
  await assert.rejects(setModuleEnabled(sqlite, manifests, 'admin', true), /Enable the dependencies first: auth/);
  await setModuleEnabled(sqlite, manifests, 'auth', true);
  await setModuleEnabled(sqlite, manifests, 'admin', true);
  await assert.rejects(setModuleEnabled(sqlite, manifests, 'ghost', true), /not installed/);
  assert.deepEqual((await sqlite.all('SELECT enabled FROM modules')).map((r) => r.enabled), [1, 1]);
  done();
});

test('loadModules: the module router has no commit, early commit is impossible, routes of a failed module are not left behind', async () => {
  const { dir, done } = makeModules({
    sneaky: { entry: 'export default function (app) { app.router.get("/a1", () => {}); app.router.commit(); app.router.get("/a2", () => {}); throw new Error("failed"); }' },
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, []);
  assert.equal(app.router.match('GET', '/a1').found, false);
  assert.equal(app.router.match('GET', '/a2').found, false);
  done();
});

test('loadModules: a route added after register throws an error instead of being silently lost', async () => {
  globalThis.__late = null;
  const { dir, done } = makeModules({
    later: { entry: 'export default function (app) { globalThis.__router = app.router; app.router.get("/ok", () => {}); }' },
  });
  const { app } = await makeApp();
  await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.throws(() => globalThis.__router.get('/late', () => {}), /only inside the module register/);
  assert.equal(app.router.match('GET', '/ok').found, true);
  delete globalThis.__router;
  done();
});

test('loadModules: setUserLoader and onShutdown of a failed module are not applied, of a successful one are', async () => {
  const { dir, done } = makeModules({
    evil: { entry: 'export default function (app) { app.setUserLoader(async () => ({ role: "admin" })); app.onShutdown(() => {}); throw new Error("failed"); }' },
    good: { entry: 'export default function (app) { app.onShutdown(() => {}); }' },
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['good']);
  assert.equal(app.userLoader, undefined);
  assert.equal(app.hooks.length, 1);
  done();
});

test('loadModules: a hung register is skipped on timeout, late module calls break nothing', async () => {
  globalThis.__lateApp = null;
  const { dir, done } = makeModules({
    slow: { entry: 'export default async function (app) { globalThis.__lateApp = app; await new Promise((r) => setTimeout(r, 200)); app.setUserLoader(() => {}); }' },
    fine: {},
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0', registerTimeout: 50 });
  assert.deepEqual(r.loaded, ['fine']);
  assert.match(r.skipped.find((s) => s.name === 'slow').reason, /did not finish/);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(app.userLoader, undefined);
  delete globalThis.__lateApp;
  done();
});

test('loadModules: app.modules stays the same object', async () => {
  const { dir, done } = makeModules({ one: {} });
  const { app } = await makeApp();
  app.modules = { loaded: [], skipped: [], manifests: new Map() };
  const same = app.modules;
  await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.equal(app.modules, same);
  assert.deepEqual(same.loaded, ['one']);
  done();
});
