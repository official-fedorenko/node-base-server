import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, rmdirSync, cpSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { createFlash } from '../core/flash.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';
import { openDatabases } from '../core/db/index.js';
import { loadModules } from '../core/modules.js';
import { main } from '../core/setup/index.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
let root, app, db, port;
const cap = { write: () => true };

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-admin-'));
  for (const d of ['views', 'public', 'i18n', 'packs', 'themes']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  for (const m of ['auth', 'admin']) cpSync(join(REPO, 'modules', m), join(root, 'modules', m), { recursive: true });
  mkdirSync(join(root, 'themes', 'night', 'public'), { recursive: true });
  writeFileSync(join(root, 'themes', 'night', 'theme.json'), JSON.stringify({ name: 'night', title: 'Night', version: '1.0.0' }));
  for (const f of ['site.css', 'admin.css']) writeFileSync(join(root, 'themes', 'night', 'public', f), ':root { --bg: red; }');
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  // The admin module imports ../../core/langs.js: link the real core (a junction, removed with rmdirSync below).
  symlinkSync(join(REPO, 'core'), join(root, 'core'), 'junction');
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en,ru', DEFAULT_LANG: 'en', ADMIN_PASSWORD: 'admin-pass-1' };
  assert.equal(await main(['--yes'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0);
  const config = loadConfig({ root, env: { ...env, TRUST_PROXY: '1' } });
  const log = createLogger({ console: Boolean(process.env.TEST_LOG) });
  db = await openDatabases(config, log);
  app = createApp({ config, log, db, passwordOptions: { log2N: 10 }, loginLimitOptions: { ipMax: 1000, loginFree: 1000 } });
  await loadModules(app, { dir: config.dirs.modules, coreVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version });
  await app.initI18n();
  port = (await app.listen(0, '127.0.0.1')).port;
  for (const [login, role] of [['alice', 'user'], ['carol', 'admin']]) {
    await db.sqlite.run('INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, ?, ?)', [login, await app.hashPassword('long-enough-1'), role, Date.now()]);
  }
});

after(async () => {
  await app.close({ grace: 100 });
  rmdirSync(join(root, 'core')); // removes only the link, never the real core
  rmSync(root, { recursive: true, force: true });
});

const call = (path, { method = 'GET', form, headers = {} } = {}) => new Promise((resolve, reject) => {
  const data = form ? new URLSearchParams(form).toString() : undefined;
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin', ...(data !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('error', reject);
  req.end(data);
});
const login = async (name, pass = 'long-enough-1') => {
  const r = await call('/login', { method: 'POST', form: { login: name, password: name === 'admin' ? 'admin-pass-1' : pass } });
  return (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='))?.split(';')[0];
};
const id = async (name) => (await db.sqlite.get('SELECT id FROM users WHERE login = ?', [name])).id;

// The outcome of an action travels as a flash notification (core/flash.js): Location stays clean, the cookie has the message.
const flashCookie = (r) => (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('flash='))?.split(';')[0];
const flashKey = (r) => {
  const c = flashCookie(r);
  return c ? createFlash(app.config.sessionSecret || 'dev-only-session-key').open(c.slice('flash='.length))?.key.replace(/^admin.msg./, '') : undefined;
};
/** Location plus the message code, like the old ?msg= form, for compact assertions. */
const withMsg = (r) => r.headers.location + (flashKey(r) ? `?msg=${flashKey(r)}` : '');
const post = (path, cookie, form = {}) => call(path, { method: 'POST', form, headers: { Cookie: cookie } });

test('access: a guest goes to login, a regular user gets 403, an admin sees the list', async () => {
  const guest = await call('/admin');
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.location, '/login?next=%2Fadmin');
  const user = await login('alice');
  assert.equal((await call('/admin', { headers: { Cookie: user } })).status, 403);
  assert.equal((await post('/admin/users/1/delete', user)).status, 403);
  const admin = await login('admin');
  const r = await call('/admin', { headers: { Cookie: admin } });
  assert.equal(r.status, 200);
  assert.match(r.text, /alice/);
  assert.match(r.text, /carol/);
  assert.match(r.headers['x-robots-tag'], /noindex/);
  assert.equal(r.headers['cache-control'], 'no-store');
  for (const p of ['/admin/log', '/admin/modules']) assert.equal((await call(p, { headers: { Cookie: admin } })).status, 200);
});

test('blocking closes sessions and login, unblocking restores them', async () => {
  const admin = await login('admin');
  const alice = await login('alice');
  const aid = await id('alice');
  assert.equal(withMsg(await post(`/admin/users/${aid}/block`, admin, { blocked: '1' })), '/admin?msg=ok');
  assert.equal((await call('/admin', { headers: { Cookie: alice } })).status, 302, 'session closed');
  assert.equal(await login('alice'), undefined, 'login closed');
  await post(`/admin/users/${aid}/block`, admin, { blocked: '0' });
  assert.ok(await login('alice'));
  const row = await db.sqlite.get("SELECT action, user_id FROM audit_log WHERE action = 'admin.user.block'");
  assert.equal(row.user_id, await id('admin'));
});

test('role changes, an unknown role is rejected, you cannot touch yourself', async () => {
  const admin = await login('admin');
  const aid = await id('alice');
  assert.equal(withMsg(await post(`/admin/users/${aid}/role`, admin, { role: 'admin' })), '/admin?msg=ok');
  assert.equal((await db.sqlite.get('SELECT role FROM users WHERE id = ?', [aid])).role, 'admin');
  assert.equal(withMsg(await post(`/admin/users/${aid}/role`, admin, { role: 'root' })), '/admin?msg=bad_role');
  assert.equal(withMsg(await post(`/admin/users/${aid}/role`, admin, { role: 'user' })), '/admin?msg=ok');
  const me = await id('admin');
  for (const [path, form] of [['block', { blocked: '1' }], ['role', { role: 'user' }], ['delete', {}]]) {
    assert.equal(withMsg(await post(`/admin/users/${me}/${path}`, admin, form)), '/admin?msg=self', path);
  }
  assert.equal(withMsg(await post('/admin/users/99999/delete', admin)), '/admin?msg=not_found');
  assert.equal(withMsg(await post('/admin/users/abc/delete', admin)), '/admin?msg=not_found');
});

test('the last active administrator cannot be stripped of rights', async () => {
  const admin = await login('admin');
  const carol = await id('carol');
  // Two admins (admin and carol): carol can be demoted, but when only one is left it is forbidden.
  const carolCookie = await login('carol');
  assert.equal(withMsg(await post(`/admin/users/${carol}/role`, admin, { role: 'user' })), '/admin?msg=ok');
  assert.equal((await call('/admin', { headers: { Cookie: carolCookie } })).status, 403);
  await db.sqlite.run("UPDATE users SET role = 'admin' WHERE login = 'carol'");
  const c2 = await login('carol');
  // admin blocks carol, then the carol admin is the only one left: admin cannot block the "last" one via carol
  await post(`/admin/users/${carol}/block`, admin, { blocked: '1' });
  assert.equal((await db.sqlite.get('SELECT blocked FROM users WHERE id = ?', [carol])).blocked, 1);
  // now the only active admin is admin; carol (blocked) cannot act, and admin cannot demote themselves
  assert.equal((await call('/admin', { headers: { Cookie: c2 } })).status, 302);
  const aid = await id('alice');
  await db.sqlite.run("UPDATE users SET role = 'admin' WHERE id = ?", [aid]);
  const alice = await login('alice');
  await db.sqlite.run('UPDATE users SET blocked = 0 WHERE id = ?', [carol]);
  assert.equal(withMsg(await post(`/admin/users/${await id('admin')}/delete`, alice)), '/admin?msg=ok');
  assert.equal((await db.sqlite.get("SELECT COUNT(*) AS n FROM users WHERE login = 'admin'")).n, 0);
  // alice and carol stay admins: carol can be deleted, and then alice is the last one
  assert.equal(withMsg(await post(`/admin/users/${carol}/delete`, alice)), '/admin?msg=ok');
  assert.equal(withMsg(await post(`/admin/users/${await id('alice')}/block`, alice, { blocked: '1' })), '/admin?msg=self');
});

test('log and modules: status, admin protection, dependencies', async () => {
  const alice = await login('alice');
  const log = await call('/admin/log', { headers: { Cookie: alice } });
  assert.match(log.text, /admin\.user\.delete/);
  const mods = await call('/admin/modules', { headers: { Cookie: alice } });
  assert.match(mods.text, /auth/);
  assert.match(mods.text, /admin/);
  assert.equal(withMsg(await post('/admin/modules/admin/toggle', alice, { enabled: '0' })), '/admin/modules?msg=protected');
  const r = await post('/admin/modules/auth/toggle', alice, { enabled: '0' });
  assert.equal(withMsg(r), '/admin/modules?msg=module_dep');
  assert.equal((await db.sqlite.get("SELECT enabled FROM modules WHERE name = 'auth'")).enabled, 1);
  assert.equal(withMsg(await post('/admin/modules/..%2Fx/toggle', alice, { enabled: '0' })), '/admin/modules?msg=protected');
});

test('an old ?msg= address shows nothing; a forged flash cookie shows nothing', async () => {
  const alice = await login('alice');
  const r = await call('/admin/modules?msg=%3Cscript%3E&err=%3Cscript%3E', { headers: { Cookie: alice } });
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /class="toast/);
  assert.doesNotMatch(r.text, /<script>%3C|<script>s*<script/);
  const forged = await call('/admin/modules', { headers: { Cookie: `${alice}; flash=eyJ0Ijoib2siLCJrIjoiYWRtaW4ubXNnLm9rIiwicCI6e319.AAAA` } });
  assert.doesNotMatch(forged.text, /class="toast/);
  const log = await call('/admin/log', { headers: { Cookie: alice } });
  assert.equal(log.status, 200);
  assert.match(JSON.stringify((await db.sqlite.get("SELECT details FROM audit_log WHERE action = 'admin.user.delete'")).details), /login/);
});

const freshAdmin = async () => {
  await db.sqlite.run("INSERT OR IGNORE INTO users (login, password_hash, role, created_at) VALUES ('erin', ?, 'admin', ?)", [await app.hashPassword('long-enough-1'), Date.now()]);
  await db.sqlite.run("UPDATE users SET blocked = 0, role = 'admin' WHERE login = 'erin'");
  return login('erin');
};
const plainUser = async () => {
  await db.sqlite.run("INSERT OR IGNORE INTO users (login, password_hash, role, created_at) VALUES ('dora', ?, 'user', ?)", [await app.hashPassword('long-enough-1'), Date.now()]);
  return login('dora');
};

test('languages: the page, installing a shipped pack, removing it, bad sources, admin only', async () => {
  const admin = await freshAdmin();
  const user = await plainUser();
  assert.equal((await call('/admin/languages', { headers: { Cookie: user } })).status, 403);
  assert.equal((await post('/admin/languages/install', user, { source: 'bundled:lt' })).status, 403);

  const page = await call('/admin/languages', { headers: { Cookie: admin } });
  assert.equal(page.status, 200);
  assert.match(page.text, /English/);
  assert.match(page.text, /built in/);
  assert.match(page.text, /Русский/, 'ru was installed by the setup wizard because LANGS lists it');
  assert.match(page.text, /bundled:lt/, 'lt is offered');
  assert.ok(!/bundled:ru/.test(page.text), 'ru is already installed');

  const ok = await post('/admin/languages/install', admin, { source: 'bundled:lt' });
  assert.equal(ok.status, 303);
  assert.equal(withMsg(ok), '/admin/languages?msg=lang_installed');
  assert.ok(existsSync(join(root, 'data', 'langs', 'lt', 'messages.json')));
  const after = await call('/admin/languages', { headers: { Cookie: `${admin}; ${flashCookie(ok)}` } });
  assert.match(after.text, /Language pack installed/);
  assert.match(after.text, /Installed, active after a restart:/);
  assert.match(after.text, /lt \(Lietuvių\)/);
  assert.ok(!/bundled:lt/.test(after.text), 'no longer offered');

  const remove = await post('/admin/languages/lt/remove', admin);
  assert.equal(withMsg(remove), '/admin/languages?msg=lang_removed');
  assert.ok(!existsSync(join(root, 'data', 'langs', 'lt')));
  assert.equal(withMsg(await post('/admin/languages/lt/remove', admin)), '/admin/languages?msg=lang_failed');
  const failed = await call('/admin/languages', { headers: { Cookie: admin } });
  assert.match(failed.text, /is not installed/, 'the reason is shown once');
  assert.ok(!/is not installed/.test((await call('/admin/languages', { headers: { Cookie: admin } })).text), 'and then it is gone');

  for (const source of ['', 'bundled:../x', 'bundled:zz', 'file:///etc/passwd', 'http://github.com/a/b', 'x'.repeat(300)]) {
    const r = await post('/admin/languages/install', admin, { source });
    assert.match(withMsg(r), /msg=lang_(bad_source|failed)$/, source);
  }
  const addr = await post('/admin/languages/install', admin, { source: 'https://github.com/only-owner' });
  assert.equal(withMsg(addr), '/admin/languages?msg=lang_failed');
  assert.match((await call('/admin/languages', { headers: { Cookie: admin } })).text, /Module address/);
  assert.equal(withMsg(await post('/admin/languages/..%2f..%2fx/remove', admin)), '/admin/languages?msg=lang_bad_source');
  const log = await db.sqlite.all("SELECT action, target FROM audit_log WHERE action LIKE 'admin.lang.%' ORDER BY id");
  assert.deepEqual(log.map((l) => `${l.action}:${l.target}`), ['admin.lang.install:lt', 'admin.lang.remove:lt']);
});

test('the language switcher of the admin pages sets the cookie and goes back to a safe page', async () => {
  const admin = await freshAdmin();
  const r = await post('/admin/lang', admin, { lang: 'ru', next: '/admin/log' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/admin/log');
  assert.match(String(r.headers['set-cookie']), /lang=ru; Path=\/; Max-Age=\d+; SameSite=Lax/);
  const ru = await call('/admin/log', { headers: { Cookie: `${admin}; lang=ru` } });
  assert.match(ru.text, /Журнал действий/);
  assert.match(ru.text, /name="lang" value="en"/);
  const bad = await post('/admin/lang', admin, { lang: 'zz', next: 'https://evil.example/' });
  assert.equal(bad.headers.location, '/admin');
  assert.equal(bad.headers['set-cookie'], undefined, 'an unknown language sets nothing');
  assert.equal((await post('/admin/lang', admin, { lang: 'ru', next: '/other' })).headers.location, '/admin');
  assert.equal((await post('/admin/lang', await plainUser(), { lang: 'ru' })).status, 403);
});

test('themes: the page, selecting a theme (applies at once), bad choices, admin only', async () => {
  const admin = await freshAdmin();
  const user = await plainUser();
  assert.equal((await call('/admin/themes', { headers: { Cookie: user } })).status, 403);
  assert.equal((await post('/admin/themes/use', user, { area: 'site', name: 'night' })).status, 403);

  const page = await call('/admin/themes', { headers: { Cookie: admin } });
  assert.equal(page.status, 200);
  assert.match(page.text, /Site theme/);
  assert.match(page.text, /Night \(night\)/);
  assert.match(page.text, /\/themes\/default\/admin\.css/, 'the admin pages use the stylesheet of the admin theme');

  // The page's own forms carry the right area for each theme.
  const forms = [...page.text.matchAll(/name="area" value="([^"]*)"><input type="hidden" name="name" value="([^"]*)"/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.deepEqual(forms.sort(), ['admin:night', 'site:night']);

  const login = await call('/login');
  assert.match(login.text, /\/themes\/default\/site\.css/);
  assert.equal(withMsg(await post('/admin/themes/use', admin, { area: 'site', name: 'night' })), '/admin/themes?msg=theme_set');
  assert.match((await call('/login')).text, /\/themes\/night\/site\.css/, 'the site changed at once');
  assert.match((await call('/admin/themes', { headers: { Cookie: admin } })).text, /\/themes\/default\/admin\.css/, 'the admin theme is separate');
  const css = await call('/themes/night/site.css');
  assert.equal(css.status, 200);
  assert.match(css.text, /--bg/);

  for (const body of [{ area: 'site', name: 'nope' }, { area: 'mobile', name: 'night' }, { area: 'site', name: '../x' }, {}]) {
    assert.equal(withMsg(await post('/admin/themes/use', admin, body)), '/admin/themes?msg=theme_bad', JSON.stringify(body));
  }
  assert.equal(withMsg(await post('/admin/themes/use', admin, { area: 'site', name: 'default' })), '/admin/themes?msg=theme_set');
  assert.match((await call('/login')).text, /\/themes\/default\/site\.css/);
  const log = await db.sqlite.all("SELECT target FROM audit_log WHERE action = 'admin.theme.use' ORDER BY id");
  assert.deepEqual(log.map((l) => l.target), ['site:night', 'site:default']);
});

test('links added by modules (app.adminLinks) appear in the admin menu', async () => {
  const admin = await freshAdmin();
  assert.ok(!/href="\/admin\/extra"/.test((await call('/admin/log', { headers: { Cookie: admin } })).text));
  app.adminLinks.push({ href: '/admin/extra', key: 'admin.nav.log' });
  try {
    const r = await call('/admin/log', { headers: { Cookie: admin } });
    assert.match(r.text, /<a href="\/admin\/extra">Action log<\/a>/);
    assert.match((await call('/admin', { headers: { Cookie: admin } })).text, /href="\/admin\/extra"/);
  } finally { app.adminLinks.pop(); }
});

test('themes from GitHub: install, update, select, remove, busy, failures as a toast, admin only, CSRF', async () => {
  const admin = await freshAdmin();
  const user = await plainUser();
  const URL = 'https://github.com/someone/theme-dusk';
  const files = {
    'theme.json': JSON.stringify({ name: 'dusk', title: 'Dusk', version: '1.0.0', kind: ['site', 'admin'] }),
    'views/partials/note.html': '<i>{{t "x"}}</i>',
    'public/site.css': 'body { color: #111; }',
    'public/admin.css': 'body { color: #222; }',
  };
  let gate = null;
  let started;
  const git = {
    lsRemoteTags: async () => [{ name: 'v1.0.0', sha: 'a'.repeat(40) }],
    clone: async (url, ref, dir) => {
      started?.();
      if (gate) await gate;
      for (const [rel, body] of Object.entries(git.files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), body);
      }
      return 'd'.repeat(40);
    },
    files,
  };
  app.themeInstallDeps = { git };
  try {
    assert.equal((await post('/admin/themes/install', user, { source: URL })).status, 403);
    assert.equal((await post('/admin/themes/dusk/remove', user)).status, 403);
    assert.equal((await call('/admin/themes/install', { method: 'POST', form: { source: URL }, headers: { Cookie: admin, 'Sec-Fetch-Site': 'cross-site' } })).status, 403, 'CSRF');
    assert.ok(!existsSync(join(root, 'themes', 'dusk')));

    const page = await call('/admin/themes', { headers: { Cookie: admin } });
    assert.match(page.text, /Install a theme/);
    assert.match(page.text, /controls the HTML of every page/);
    assert.match(page.text, /name="source"/);
    assert.match(page.text, /Installed themes/);
    assert.ok(!/themes\/default\/remove|themes\/dusk\/remove/.test(page.text), 'no Remove button for default or for a theme that is not installed');

    const ok = await post('/admin/themes/install', admin, { source: URL });
    assert.equal(withMsg(ok), '/admin/themes?msg=theme_installed');
    assert.ok(existsSync(join(root, 'themes', 'dusk', 'theme.json')));
    assert.equal(JSON.parse(readFileSync(join(root, 'themes.lock'), 'utf8')).themes.dusk.sha, 'd'.repeat(40));
    const after = await call('/admin/themes', { headers: { Cookie: `${admin}; ${flashCookie(ok)}` } });
    assert.match(after.text, /Theme installed/);
    assert.match(after.text, /Dusk \(dusk\)/, 'listed at once, no restart');
    assert.match(after.text, /someone\/theme-dusk@v1\.0\.0/, 'the source is shown');
    assert.match(after.text, /shipped/);
    assert.match(after.text, /action="\/admin\/themes\/dusk\/remove"/);

    // an update of the same theme
    files['theme.json'] = JSON.stringify({ name: 'dusk', title: 'Dusk', version: '1.1.0', kind: ['site', 'admin'] });
    assert.equal(withMsg(await post('/admin/themes/install', admin, { source: URL })), '/admin/themes?msg=theme_installed');
    assert.match((await call('/admin/themes', { headers: { Cookie: admin } })).text, /1\.1\.0/);

    // select it: the site changes at once, and it cannot be removed while selected
    assert.equal(withMsg(await post('/admin/themes/use', admin, { area: 'site', name: 'dusk' })), '/admin/themes?msg=theme_set');
    assert.match((await call('/login')).text, /\/themes\/dusk\/site\.css/);
    assert.ok(!/action="\/admin\/themes\/dusk\/remove"/.test((await call('/admin/themes', { headers: { Cookie: admin } })).text), 'no Remove button while in use');
    const refused = await post('/admin/themes/dusk/remove', admin);
    assert.equal(withMsg(refused), '/admin/themes?msg=theme_failed');
    assert.match((await call('/admin/themes', { headers: { Cookie: admin } })).text, /is selected; select another theme first/);
    assert.ok(existsSync(join(root, 'themes', 'dusk')));
    await post('/admin/themes/use', admin, { area: 'site', name: 'default' });

    // failures: the reason is shown once as a toast, the old theme stays
    files['public/evil.js'] = 'alert(1)';
    assert.equal(withMsg(await post('/admin/themes/install', admin, { source: URL })), '/admin/themes?msg=theme_failed');
    assert.match((await call('/admin/themes', { headers: { Cookie: admin } })).text, /public\/evil\.js: the file type/);
    assert.ok(!/public\/evil\.js/.test((await call('/admin/themes', { headers: { Cookie: admin } })).text), 'shown once');
    assert.match(readFileSync(join(root, 'themes', 'dusk', 'theme.json'), 'utf8'), /1\.1\.0/);
    delete files['public/evil.js'];
    for (const source of ['', 'file:///etc/passwd', 'http://github.com/a/b', 'x'.repeat(300)]) {
      assert.equal(withMsg(await post('/admin/themes/install', admin, { source })), '/admin/themes?msg=theme_bad_source', source);
    }
    assert.equal(withMsg(await post('/admin/themes/install', admin, { source: 'https://github.com/only-owner' })), '/admin/themes?msg=theme_failed');
    assert.match((await call('/admin/themes', { headers: { Cookie: admin } })).text, /Module address/);
    assert.equal(withMsg(await post('/admin/themes/..%2f..%2fx/remove', admin)), '/admin/themes?msg=theme_bad_source');
    assert.equal(withMsg(await post('/admin/themes/default/remove', admin)), '/admin/themes?msg=theme_failed');
    assert.match((await call('/admin/themes', { headers: { Cookie: admin } })).text, /cannot be removed/);
    assert.equal(withMsg(await post('/admin/themes/night/remove', admin)), '/admin/themes?msg=theme_failed', 'a hand-made theme is not removed');
    assert.ok(existsSync(join(root, 'themes', 'night')) && existsSync(join(root, 'themes', 'default', 'theme.json')));

    // one installation at a time
    let release;
    gate = new Promise((r) => { release = r; });
    const begun = new Promise((r) => { started = r; });
    const first = post('/admin/themes/install', admin, { source: URL });
    await begun;
    assert.equal(withMsg(await post('/admin/themes/install', admin, { source: URL })), '/admin/themes?msg=theme_busy');
    release();
    gate = null;
    assert.equal(withMsg(await first), '/admin/themes?msg=theme_installed');
    started = undefined;

    // removal
    assert.equal(withMsg(await post('/admin/themes/dusk/remove', admin)), '/admin/themes?msg=theme_removed');
    assert.ok(!existsSync(join(root, 'themes', 'dusk')));
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'themes.lock'), 'utf8')).themes, {});
    assert.ok(!/Dusk \(dusk\)/.test((await call('/admin/themes', { headers: { Cookie: admin } })).text));
    const log = await db.sqlite.all("SELECT action, target FROM audit_log WHERE action LIKE 'themes.%' ORDER BY id");
    assert.deepEqual(log.map((l) => `${l.action}:${l.target}`), ['themes.install:dusk', 'themes.install:dusk', 'themes.install:dusk', 'themes.remove:dusk']);
  } finally {
    delete app.themeInstallDeps;
    rmSync(join(root, 'themes', 'dusk'), { recursive: true, force: true });
    app.themes.rescan();
  }
});
