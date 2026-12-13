import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanThemes, createThemes, DEFAULT_THEME } from '../core/themes.js';
import { createViews } from '../core/views.js';
import { DatabaseSync } from 'node:sqlite';
import http, { createServer } from 'node:http';

function root(files) {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-themes-'));
  for (const [rel, text] of Object.entries(files)) {
    const f = join(dir, rel);
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, text);
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const meta = (o) => JSON.stringify({ name: 'x', title: 'X', version: '1.0.0', ...o });
const memoryDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER NOT NULL)');
  return { sqlite: { get: async (s, p = []) => db.prepare(s).get(...p), run: async (s, p = []) => db.prepare(s).run(...p) } };
};

test('scanThemes: valid themes are read; broken ones are skipped with a reason', () => {
  const p = root({
    'default/theme.json': meta({ name: 'default', title: 'Default' }),
    'dark/theme.json': meta({ name: 'dark', kind: 'admin', styles: { admin: ['a.css', 'b.css'] } }),
    'wrongname/theme.json': meta({ name: 'other' }),
    'nojson/readme.txt': 'x',
    'badtitle/theme.json': meta({ name: 'badtitle', title: '<b>x</b>' }),
    'badver/theme.json': meta({ name: 'badver', version: 'one' }),
    'badkind/theme.json': meta({ name: 'badkind', kind: 'mobile' }),
    'badcss/theme.json': meta({ name: 'badcss', styles: { site: ['../x.css'] } }),
    'Upper/theme.json': meta({ name: 'Upper' }),
  });
  const reasons = [];
  const themes = scanThemes(p.dir, { warn: (m) => reasons.push(m) });
  assert.deepEqual([...themes.keys()], ['dark', 'default']);
  assert.deepEqual(themes.get('dark').kinds, ['admin']);
  assert.deepEqual(themes.get('dark').styles.admin, ['a.css', 'b.css']);
  assert.deepEqual(themes.get('default').styles, { site: ['site.css'], admin: ['admin.css'] });
  assert.equal(reasons.length, 6, reasons.join('; '));
  assert.ok(reasons.some((r) => /does not match/.test(r)) && reasons.some((r) => /styles\.site/.test(r)) && reasons.some((r) => /kind/.test(r)));
  p.done();
});

test('the view lookup: the theme first, then project and modules, then the default theme', async () => {
  const p = root({
    'default/theme.json': meta({ name: 'default' }),
    'default/views/layouts/base.html': '<d>{{@content}}</d>',
    'default/views/home.html': `{{layout 'base'}}default home`,
    'default/views/only-default.html': 'od',
    'dark/theme.json': meta({ name: 'dark' }),
    'dark/views/layouts/base.html': '<dark>{{@content}}</dark>',
    'dark/views/login.html': `{{layout 'base'}}dark login`,
    'project/home.html': `{{layout 'base'}}project home`,
    'mod/login.html': `{{layout 'base'}}module login`,
    'mod/only-mod.html': 'om',
  });
  const db = memoryDb();
  const themes = createThemes({ config: { dirs: { themes: p.dir }, isProd: false }, db, log: {} });
  const views = createViews({ dirs: [join(p.dir, 'project'), join(p.dir, 'mod')] });
  const dark = themes.get('dark');
  const dflt = themes.get(DEFAULT_THEME);
  const r = (view, theme) => views.render(view, {}, {}, themes.viewDirs(theme));
  assert.equal(await r('login', dark), '<dark>dark login</dark>', 'the theme overrides a module page and its layout');
  assert.equal(await r('login', dflt), '<d>module login</d>', 'without an override the module page is used, in the default layout');
  assert.equal(await r('home', dark), '<dark>project home</dark>', 'a project page beats the default theme page');
  assert.equal(await r('only-default', dark), 'od');
  assert.equal(await r('only-mod', dark), 'om');
  await assert.rejects(r('nope', dark), /not found/);
  p.done();
});

test('select and pick: stored in settings, kinds are checked, a broken choice falls back to the default theme', async () => {
  const p = root({
    'default/theme.json': meta({ name: 'default' }),
    'adm/theme.json': meta({ name: 'adm', kind: 'admin' }),
  });
  const db = memoryDb();
  const warnings = [];
  const themes = createThemes({ config: { dirs: { themes: p.dir } }, db, log: { warn: (m) => warnings.push(m) } });
  assert.equal((await themes.pick('site')).name, 'default');
  await themes.select('admin', 'adm');
  assert.equal((await themes.pick('admin')).name, 'adm');
  assert.equal((await themes.pick('site')).name, 'default');
  await assert.rejects(themes.select('site', 'adm'), /not made for site/);
  await assert.rejects(themes.select('site', 'nope'), /unknown theme/);
  await assert.rejects(themes.select('mobile', 'default'), /unknown area/);
  // A choice stored earlier for a theme that was removed afterwards.
  await db.sqlite.run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)', ['theme.site', 'gone']);
  const again = createThemes({ config: { dirs: { themes: p.dir } }, db, log: { warn: (m) => warnings.push(m) } });
  assert.equal((await again.pick('site')).name, 'default');
  assert.ok(warnings.some((w) => /gone/.test(w)));
  p.done();
});

test('theme files are served from themes/<name>/public only', async () => {
  const p = root({
    'default/theme.json': meta({ name: 'default' }),
    'default/public/site.css': 'body{}',
    'default/views/home.html': 'view source',
  });
  const themes = createThemes({ config: { dirs: { themes: p.dir } }, db: memoryDb(), log: {} });
  const server = createServer(async (req, res) => {
    if (!(await themes.serveAsset(req, res, req.url.split('?')[0]))) { res.writeHead(404); res.end('no'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] }));
    }).on('error', reject);
  });
  try {
    const ok = await get('/themes/default/site.css');
    assert.deepEqual([ok.status, ok.body, ok.type], [200, 'body{}', 'text/css; charset=utf-8']);
    for (const bad of ['/themes/default/views/home.html', '/themes/default/theme.json', '/themes/nope/site.css', '/themes/default/../theme.json', '/themes/default/%2e%2e/theme.json', '/other/site.css', '/themes/default/']) {
      assert.equal((await get(bad)).status, 404, bad);
    }
  } finally { server.close(); p.done(); }
});
