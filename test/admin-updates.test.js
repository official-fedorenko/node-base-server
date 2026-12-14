import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, rmdirSync, cpSync, readFileSync, readdirSync, symlinkSync, existsSync } from 'node:fs';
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
import { generateKeyPair, buildPackage } from '../core/pkg.js';
import { readLock } from '../core/setup/lock.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEYS = generateKeyPair();
const OTHER = generateKeyPair();
let root, work, app, db, port;
const cap = { write: () => true };

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-upd-'));
  work = mkdtempSync(join(tmpdir(), 'nbs-updsrc-'));
  for (const d of ['views', 'public', 'i18n', 'packs', 'themes']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  for (const m of ['auth', 'admin']) cpSync(join(REPO, 'modules', m), join(root, 'modules', m), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(REPO, 'core'), join(root, 'core'), 'junction'); // the admin module imports ../../core/
  writeFileSync(join(root, 'trust.json'), JSON.stringify({ keys: { acme: KEYS.publicKey } }));
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en,ru', DEFAULT_LANG: 'en', ADMIN_PASSWORD: 'admin-pass-1' };
  assert.equal(await main(['--yes'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0);
  const config = loadConfig({ root, env });
  db = await openDatabases(config, createLogger({ console: false }));
  app = createApp({ config, log: createLogger({ console: false }), db, passwordOptions: { log2N: 10 }, loginLimitOptions: { ipMax: 1000, loginFree: 1000 } });
  await loadModules(app, { dir: config.dirs.modules, coreVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version });
  await app.initI18n();
  port = (await app.listen(0, '127.0.0.1')).port;
  await db.sqlite.run('INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, ?, ?)', ['alice', await app.hashPassword('long-enough-1'), 'user', Date.now()]);
  await db.sqlite.run('INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, ?, ?)', ['carol', await app.hashPassword('long-enough-1'), 'admin', Date.now()]);
});

after(async () => {
  await app.close({ grace: 100 });
  rmdirSync(join(root, 'core'));
  rmSync(root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

const call = (path, { method = 'GET', form, raw, headers = {} } = {}) => new Promise((resolve, reject) => {
  const data = raw ?? (form ? new URLSearchParams(form).toString() : undefined);
  const type = raw ? 'application/octet-stream' : 'application/x-www-form-urlencoded';
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin', ...(data !== undefined ? { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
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
const flashKey = (r) => {
  const c = (r.headers['set-cookie'] ?? []).find((x) => x.startsWith('flash='))?.split(';')[0];
  return c ? createFlash(app.config.sessionSecret || 'dev-only-session-key').open(c.slice('flash='.length))?.key.replace(/^admin.msg./, '') : undefined;
};
const post = (path, cookie, form = {}) => call(path, { method: 'POST', form, headers: { Cookie: cookie } });
const upload = (cookie, buf, headers = {}) => call('/admin/updates/upload', { method: 'POST', raw: buf, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });

const files = (version) => ({
  'module.json': JSON.stringify({ name: 'reports', version, core: '>=0.1.0 <1.0.0', db: ['sqlite'] }),
  'index.js': `export default async function register() {}\n// ${version}\n`,
  'migrations/sqlite/001_init.sql': 'CREATE TABLE IF NOT EXISTS reports_item (id INTEGER PRIMARY KEY);',
});
async function pkg(version, { key = KEYS.privateKey, signer = 'acme' } = {}) {
  const dir = join(work, `src-${version}-${signer}`);
  for (const [rel, text] of Object.entries(files(version))) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); }
  return buildPackage({ dir, privateKey: key, signer });
}
const tokenOf = (r) => /\/admin\/updates\/review\/([0-9a-f]{32})/.exec(JSON.parse(r.text).next)[1];

test('access: the page is for admins only, the menu has the link', async () => {
  assert.equal((await call('/admin/updates')).status, 302);
  assert.equal((await call('/admin/updates', { headers: { Cookie: await login('alice') } })).status, 403);
  const admin = await login('admin');
  const r = await call('/admin/updates', { headers: { Cookie: admin } });
  assert.equal(r.status, 200);
  assert.match(r.text, /href="\/admin\/updates"/);
  assert.match(r.text, /acme/, 'the trusted key id is shown');
  assert.match(r.headers['x-robots-tag'], /noindex/);
  for (const m of [() => upload(undefined, Buffer.from('x')), async () => upload(await login('alice'), Buffer.from('x'))]) assert.ok([401, 403].includes((await m()).status));
});

test('upload needs the same-origin check like every POST', async () => {
  const admin = await login('admin');
  const r = await call('/admin/updates/upload', { method: 'POST', raw: await pkg('1.0.0'), headers: { Cookie: admin, 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(r.status, 403);
});

test('a bad file is refused with a clear reason and nothing is stored', async () => {
  const admin = await login('admin');
  const garbage = await upload(admin, Buffer.from('this is not a package at all, just text'));
  assert.equal(garbage.status, 400);
  assert.match(JSON.parse(garbage.text).error, /not a node-base-server package/);
  const untrusted = await upload(admin, await pkg('1.0.0', { key: OTHER.privateKey, signer: 'mallory' }));
  assert.equal(untrusted.status, 400);
  assert.match(JSON.parse(untrusted.text).error, /not in trust\.json/);
  const forged = await upload(admin, await pkg('1.0.0', { key: OTHER.privateKey, signer: 'acme' }));
  assert.match(JSON.parse(forged.text).error, /signature does not match/);
  const empty = await upload(admin, Buffer.alloc(0));
  assert.equal(empty.status, 400);
  assert.equal(existsSync(join(root, 'data', 'packages', 'incoming')) ? readdirSync(join(root, 'data', 'packages', 'incoming')).length : 0, 0);
  assert.equal(existsSync(join(root, 'modules', 'reports')), false);
});

test('the whole flow: upload, review, confirm, installed; the audit log and the lock are written', async () => {
  const admin = await login('admin');
  const up = await upload(admin, await pkg('1.0.0'));
  assert.equal(up.status, 200, up.text);
  const token = tokenOf(up);
  assert.equal(existsSync(join(root, 'modules', 'reports')), false, 'nothing is installed before the confirmation');

  const review = await call(`/admin/updates/review/${token}`, { headers: { Cookie: admin } });
  assert.equal(review.status, 200);
  assert.match(review.text, /reports/);
  assert.match(review.text, /1\.0\.0/);
  assert.match(review.text, /acme/);
  assert.match(review.text, /name="token"/);

  // someone else's token does not work
  const other = await login('carol');
  const stolen = await call(`/admin/updates/review/${token}`, { headers: { Cookie: other } });
  assert.equal(stolen.status, 303);
  assert.equal(flashKey(stolen), 'update_bad_token');
  assert.equal(flashKey(await post('/admin/updates/install', other, { token })), 'update_bad_token');
  assert.equal(existsSync(join(root, 'modules', 'reports')), false);

  const done = await post('/admin/updates/install', admin, { token });
  assert.equal(done.status, 303);
  assert.equal(flashKey(done), 'update_installed');
  assert.ok(existsSync(join(root, 'modules', 'reports', 'index.js')));
  assert.equal((await readLock(root)).modules.reports.signer, 'acme');
  assert.ok(await db.sqlite.get("SELECT 1 FROM sqlite_master WHERE name = 'reports_item'"));
  assert.equal(readdirSync(join(root, 'data', 'packages', 'incoming')).length, 0, 'the temporary upload is removed');
  const log = await db.sqlite.get("SELECT details FROM audit_log WHERE action = 'admin.update.install'");
  assert.equal(JSON.parse(log.details).version, '1.0.0');
  assert.ok(await db.sqlite.get("SELECT 1 FROM audit_log WHERE action = 'admin.update.upload'"));

  // the token is single-use
  assert.equal(flashKey(await post('/admin/updates/install', admin, { token })), 'update_bad_token');

  const page = await call('/admin/updates', { headers: { Cookie: admin } });
  assert.match(page.text, /reports/);
  assert.match(page.text, /restart/i, 'the page says a restart is needed');
});

test('an upgrade, the same package again, an older one; cancel removes the upload', async () => {
  const admin = await login('admin');
  const up2 = await upload(admin, await pkg('1.1.0'));
  const t2 = tokenOf(up2);
  assert.match((await call(`/admin/updates/review/${t2}`, { headers: { Cookie: admin } })).text, /1\.0\.0/, 'the installed version is shown');
  assert.equal(flashKey(await post('/admin/updates/install', admin, { token: t2 })), 'update_installed');
  assert.match(readFileSync(join(root, 'modules', 'reports', 'index.js'), 'utf8'), /1\.1\.0/);
  assert.ok(readdirSync(join(root, 'data', 'backup')).length >= 1, 'a backup is made before an upgrade');

  const same = await upload(admin, await pkg('1.1.0'));
  const rs = await call(`/admin/updates/review/${tokenOf(same)}`, { headers: { Cookie: admin } });
  assert.doesNotMatch(rs.text, /action="\/admin\/updates\/install"/, 'no install button for the same package');

  const old = await upload(admin, await pkg('1.0.0'));
  const ro = await call(`/admin/updates/review/${tokenOf(old)}`, { headers: { Cookie: admin } });
  assert.match(ro.text, /older/);
  assert.doesNotMatch(ro.text, /action="\/admin\/updates\/install"/);
  const t = tokenOf(old);
  const cancel = await post('/admin/updates/cancel', admin, { token: t });
  assert.equal(cancel.status, 303);
  assert.equal(flashKey(await post('/admin/updates/install', admin, { token: t })), 'update_bad_token');
  assert.equal(readdirSync(join(root, 'data', 'packages', 'incoming')).filter((n) => n.startsWith(t)).length, 0);
  assert.match(readFileSync(join(root, 'modules', 'reports', 'index.js'), 'utf8'), /1\.1\.0/);
});

test('a malformed token is just "not found"; restart without a supervisor is refused; trust.json is never changed', async () => {
  const admin = await login('admin');
  const before = readFileSync(join(root, 'trust.json'), 'utf8');
  for (const t of ['x', '../../etc/passwd', 'g'.repeat(32), '0'.repeat(32)]) {
    const r = await call(`/admin/updates/review/${encodeURIComponent(t)}`, { headers: { Cookie: admin } });
    assert.ok(r.status === 303 || r.status === 404, `${t}: ${r.status}`);
  }
  assert.equal(flashKey(await post('/admin/updates/install', admin, { token: '../x' })), 'update_bad_token');
  assert.equal(flashKey(await post('/admin/updates/restart', admin)), 'update_no_restart');
  assert.equal(readFileSync(join(root, 'trust.json'), 'utf8'), before);
  for (const p of ['/admin/updates/trust', '/admin/trust']) assert.equal((await post(p, admin, { id: 'x', key: 'y' })).status, 404);
});
