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

/** Создаёт папку modules/ из описания { имя: { manifest, files } }. */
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

test('validateManifest: хороший манифест получает значения по умолчанию и замораживается', () => {
  const m = validateManifest(manifest(), 'm');
  assert.deepEqual([m.db, m.entry, m.requires, m.npm, m.commands], [['sqlite'], 'index.js', {}, {}, {}]);
  assert.throws(() => { m.name = 'x'; }, TypeError);
});

test('validateManifest: все проблемы собираются разом', () => {
  assert.throws(
    () => validateManifest({ name: 'Bad', version: '1.0', core: 'x', db: ['mysql'], requires: { m: '^1.0.0' }, foo: 1, entry: '../x.js' }, 'bad'),
    (e) => e instanceof ManifestError && e.problems.length >= 6,
  );
  assert.throws(() => validateManifest([], 'm'), ManifestError);
  assert.throws(() => validateManifest(manifest({ name: 'other' }), 'm'), /не совпадает с папкой/);
});

test('validateManifest: пути только внутри модуля', () => {
  for (const bad of ['../x.js', '/etc/x.js', 'C:/x.js', 'a\\b.js', 'a/../b.js', 'x.txt', '', './x.js', 'a//b.js']) {
    assert.throws(() => validateManifest(manifest({ entry: bad }), 'm'), ManifestError, bad);
    assert.throws(() => validateManifest(manifest({ setup: bad }), 'm'), ManifestError, bad);
    assert.throws(() => validateManifest(manifest({ commands: { passwd: bad } }), 'm'), ManifestError, bad);
  }
  assert.equal(validateManifest(manifest({ entry: 'src/main.mjs', setup: 'cli/setup.js', commands: { passwd: 'cli/passwd.js' } }), 'm').entry, 'src/main.mjs');
});

test('validateManifest: npm только диапазоны версий, без git, URL, file:, алиасов', () => {
  assert.equal(validateManifest(manifest({ npm: { 'some-pkg': '^2.0.0', '@scope/p': '>=1.0.0 <2' } }), 'm').npm['some-pkg'], '^2.0.0');
  for (const bad of ['latest', 'next', 'github:user/repo', 'git+https://x/y.git', 'file:../x', 'https://x/y.tgz', 'npm:other@1', '--registry=x', '']) {
    assert.throws(() => validateManifest(manifest({ npm: { pkg: bad } }), 'm'), ManifestError, bad);
  }
  assert.throws(() => validateManifest(manifest({ npm: { '../evil': '1.0.0' } }), 'm'), ManifestError);
});

test('readManifests: плохие модули попадают в errors, хорошие читаются', async () => {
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
  assert.deepEqual((await readManifests(join(dir, 'нет'))).errors, []);
  done();
});

test('loadModules: загружает, регистрирует маршруты, заполняет таблицу modules', async () => {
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

test('loadModules: выключенный модуль не грузится, версия в таблице обновляется', async () => {
  const { dir, done } = makeModules({ alpha: {} });
  const { app, sqlite } = await makeApp();
  await sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 0, ?, ?)', ['alpha', '0.0.1', 1]);
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, []);
  assert.deepEqual(r.skipped, [{ name: 'alpha', reason: 'выключен' }]);
  assert.equal((await sqlite.get('SELECT version, enabled FROM modules')).version, '1.0.0');
  assert.equal((await sqlite.get('SELECT enabled FROM modules')).enabled, 0);
  done();
});

test('loadModules: зависимости раньше зависимых, нехватка зависимости и версия пропускают модуль', async () => {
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
  assert.match(reasons.old, /версия 1\.0\.0 не подходит/);
  assert.match(reasons.lonely, /не установлен/);
  assert.match(reasons.chain, /не загружен/);
  delete globalThis.__order;
  done();
});

test('loadModules: циклическая зависимость пропускает участников цикла', async () => {
  const { dir, done } = makeModules({
    a: { manifest: { name: 'a', version: '1.0.0', core: '^0.1.0', requires: { b: '^1.0.0' } } },
    b: { manifest: { name: 'b', version: '1.0.0', core: '^0.1.0', requires: { a: '^1.0.0' } } },
    c: {},
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['c']);
  assert.deepEqual(r.skipped.map((s) => s.reason), ['циклическая зависимость', 'циклическая зависимость']);
  done();
});

test('loadModules: версия ядра, Postgres', async () => {
  const { dir, done } = makeModules({
    newer: { manifest: { name: 'newer', version: '1.0.0', core: '>=0.2.0' } },
    pgonly: { manifest: { name: 'pgonly', version: '1.0.0', core: '^0.1.0', db: ['pg'] } },
    both: { manifest: { name: 'both', version: '1.0.0', core: '^0.1.0', db: ['sqlite', 'pg'] } },
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['both']);
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.name, s.reason]));
  assert.match(reasons.newer, /нужно ядро/);
  assert.match(reasons.pgonly, /Postgres/);
  done();
});

test('loadModules: ошибка register или миграции пропускает модуль, остальные работают, маршруты не остаются', async () => {
  const { dir, done } = makeModules({
    thrower: { entry: 'export default async function () { throw new Error("сломался"); }' },
    halfway: { entry: 'export default function (app) { app.router.get("/half", () => {}); app.router.get("/half", () => {}); }' },
    nofn: { entry: 'export const x = 1;' },
    badsql: { files: { 'migrations/sqlite/001_x.sql': 'CREATE TABLE ok_t (a); INSERT INTO нет_такой VALUES (1);' } },
    fine: {},
  });
  const { app, sqlite } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['fine']);
  assert.equal(r.skipped.length, 4);
  assert.match(r.skipped.find((s) => s.name === 'thrower').reason, /сломался/);
  assert.match(r.skipped.find((s) => s.name === 'nofn').reason, /register/);
  assert.equal(app.router.match('GET', '/half').found, false); // откат временного списка
  assert.equal(await sqlite.get("SELECT name FROM sqlite_master WHERE name = 'ok_t'"), undefined);
  done();
});

test('loadModules: миграции модуля применяются к базе', async () => {
  const { dir, done } = makeModules({ notes: { files: { 'migrations/sqlite/001_notes.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)' } } });
  const { app, sqlite } = await makeApp();
  await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.ok(await sqlite.get("SELECT name FROM sqlite_master WHERE name = 'notes'"));
  assert.equal((await sqlite.get("SELECT COUNT(*) AS n FROM schema_migrations WHERE module = 'notes'")).n, 1);
  done();
});

test('setModuleEnabled: зависимые блокируют выключение, выключенные зависимости блокируют включение', async () => {
  const { dir, done } = makeModules({
    auth: {},
    admin: { manifest: { name: 'admin', version: '1.0.0', core: '^0.1.0', requires: { auth: '^1.0.0' } } },
  });
  const { app, sqlite } = await makeApp();
  const { manifests } = await loadModules(app, { dir, coreVersion: '0.1.0' });
  await assert.rejects(setModuleEnabled(sqlite, manifests, 'auth', false), /зависят admin/);
  await setModuleEnabled(sqlite, manifests, 'admin', false);
  await setModuleEnabled(sqlite, manifests, 'auth', false);
  await assert.rejects(setModuleEnabled(sqlite, manifests, 'admin', true), /включите зависимости: auth/);
  await setModuleEnabled(sqlite, manifests, 'auth', true);
  await setModuleEnabled(sqlite, manifests, 'admin', true);
  await assert.rejects(setModuleEnabled(sqlite, manifests, 'ghost', true), /не установлен/);
  assert.deepEqual((await sqlite.all('SELECT enabled FROM modules')).map((r) => r.enabled), [1, 1]);
  done();
});

test('loadModules: router модуля без commit, досрочный commit невозможен, маршруты упавшего модуля не остаются', async () => {
  const { dir, done } = makeModules({
    sneaky: { entry: 'export default function (app) { app.router.get("/a1", () => {}); app.router.commit(); app.router.get("/a2", () => {}); throw new Error("упал"); }' },
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, []);
  assert.equal(app.router.match('GET', '/a1').found, false);
  assert.equal(app.router.match('GET', '/a2').found, false);
  done();
});

test('loadModules: маршрут, добавленный после register, бросает ошибку, а не теряется молча', async () => {
  globalThis.__late = null;
  const { dir, done } = makeModules({
    later: { entry: 'export default function (app) { globalThis.__router = app.router; app.router.get("/ok", () => {}); }' },
  });
  const { app } = await makeApp();
  await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.throws(() => globalThis.__router.get('/late', () => {}), /только внутри register/);
  assert.equal(app.router.match('GET', '/ok').found, true);
  delete globalThis.__router;
  done();
});

test('loadModules: setUserLoader и onShutdown упавшего модуля не применяются, успешного применяются', async () => {
  const { dir, done } = makeModules({
    evil: { entry: 'export default function (app) { app.setUserLoader(async () => ({ role: "admin" })); app.onShutdown(() => {}); throw new Error("упал"); }' },
    good: { entry: 'export default function (app) { app.onShutdown(() => {}); }' },
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.deepEqual(r.loaded, ['good']);
  assert.equal(app.userLoader, undefined);
  assert.equal(app.hooks.length, 1);
  done();
});

test('loadModules: зависший register пропускается по таймауту, поздние вызовы модуля ничего не ломают', async () => {
  globalThis.__lateApp = null;
  const { dir, done } = makeModules({
    slow: { entry: 'export default async function (app) { globalThis.__lateApp = app; await new Promise((r) => setTimeout(r, 200)); app.setUserLoader(() => {}); }' },
    fine: {},
  });
  const { app } = await makeApp();
  const r = await loadModules(app, { dir, coreVersion: '0.1.0', registerTimeout: 50 });
  assert.deepEqual(r.loaded, ['fine']);
  assert.match(r.skipped.find((s) => s.name === 'slow').reason, /не завершился/);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(app.userLoader, undefined);
  delete globalThis.__lateApp;
  done();
});

test('loadModules: app.modules остаётся тем же объектом', async () => {
  const { dir, done } = makeModules({ one: {} });
  const { app } = await makeApp();
  app.modules = { loaded: [], skipped: [], manifests: new Map() };
  const same = app.modules;
  await loadModules(app, { dir, coreVersion: '0.1.0' });
  assert.equal(app.modules, same);
  assert.deepEqual(same.loaded, ['one']);
  done();
});
