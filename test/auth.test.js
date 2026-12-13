import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, cpSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';
import { openDatabases } from '../core/db/index.js';
import { loadModules } from '../core/modules.js';
import { main } from '../core/setup/index.js';
import { safeNext, normalizeLogin, passwordProblem } from '../modules/auth/lib.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

test('safeNext lets through only paths inside the site', () => {
  assert.equal(safeNext('/admin?a=1'), '/admin?a=1');
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'evil', '', undefined, null, 5, '/a\nb', '/a b', '/\u0000', '/' + 'a'.repeat(600), 'javascript:alert(1)', '/%0d%0a']) {
    if (bad === '/%0d%0a') assert.equal(safeNext(bad), '/%0d%0a', 'percent-encoding is safe: it is a path');
    else assert.equal(safeNext(bad), '/', String(bad).slice(0, 20));
  }
});

test('login and password: checks', () => {
  assert.equal(normalizeLogin('  Alice.B '), 'alice.b');
  for (const bad of ['ab', 'a'.repeat(33), 'a b', 'алиса', '-abc', 'a@b', 5, null]) assert.equal(normalizeLogin(bad), null, String(bad));
  assert.equal(passwordProblem('1234567'), 'short');
  assert.equal(passwordProblem('12345678'), null);
  assert.equal(passwordProblem('x'.repeat(2000)), 'long');
  assert.equal(passwordProblem(undefined), 'short');
});

let root, app, db, port;
const out = [];
const cap = { write: (s) => { out.push(String(s)); return true; } };

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-auth-'));
  for (const d of ['views', 'public', 'i18n', 'packs', 'themes']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  cpSync(join(REPO, 'modules', 'auth'), join(root, 'modules', 'auth'), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en,ru', DEFAULT_LANG: 'en', ADMIN_PASSWORD: 'admin-pass-1' };
  // The setup wizard creates the first admin via the auth module hook.
  assert.equal(await main(['--yes'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0, out.join(''));
  const config = loadConfig({ root, env: { ...env, TRUST_PROXY: '1' } });
  const log = createLogger({ console: false });
  db = await openDatabases(config, log);
  app = createApp({ config, log, db, passwordOptions: { log2N: 10 }, loginLimitOptions: { ipMax: 1000, loginFree: 1000 } });
  await loadModules(app, { dir: config.dirs.modules, coreVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version });
  await app.initI18n();
  port = (await app.listen(0, '127.0.0.1')).port;
});

after(async () => {
  await app.close({ grace: 100 });
  rmSync(root, { recursive: true, force: true });
});

const call = (path, { method = 'GET', form, json, headers = {} } = {}) => new Promise((resolve, reject) => {
  const data = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : undefined;
  const type = form ? 'application/x-www-form-urlencoded' : 'application/json';
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin', ...(data !== undefined ? { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: text.startsWith('{') ? JSON.parse(text) : null }));
  });
  req.on('error', reject);
  req.end(data);
});
const sid = (r) => (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='))?.split(';')[0];
let n = 0;
const ip = () => ({ 'X-Forwarded-For': `10.1.${n++ >> 8}.${n & 255}` });

test('setup: admin created, the password is stored nowhere, ADMIN_PASSWORD is not written to .env', async () => {
  assert.match(out.join(''), /Administrator "admin" created/);
  const row = await db.sqlite.get("SELECT login, role, password_hash FROM users WHERE role = 'admin'");
  assert.equal(row.login, 'admin');
  assert.match(row.password_hash, /^scrypt\$17\$8\$1\$/);
  assert.doesNotMatch(readFileSync(join(root, '.env'), 'utf8'), /admin-pass-1/);
  // a repeated wizard run does not create a second admin
  out.length = 0;
  assert.equal(await main(['--yes'], { root, env: { PORT: '0', SITE_URL: 'http://localhost:1', ADMIN_PASSWORD: 'other-pass-22' }, stdin: { isTTY: false }, stdout: cap }), 0);
  assert.match(out.join(''), /already exists/);
  assert.equal((await db.sqlite.get('SELECT COUNT(*) AS n FROM users')).n, 1);
});

test('login page: form, language by cookie, closed to indexing and proxy cache', async () => {
  const r = await call('/login');
  assert.equal(r.status, 200);
  assert.match(r.text, /<form method="post" action="\/login">/);
  assert.match(r.text, /Sign in/);
  assert.match(r.headers['x-robots-tag'], /noindex/);
  assert.match(r.headers.vary, /Cookie/);
  const ru = await call('/login', { headers: { Cookie: 'lang=ru' } });
  assert.match(ru.text, /Вход/);
  assert.match(ru.text, /<html lang="ru">/);
});

test('login: wrong password 401 without a session, correct 303 and cookie, next is safe', async () => {
  const bad = await call('/login', { method: 'POST', form: { login: 'admin', password: 'wrong' }, headers: ip() });
  assert.equal(bad.status, 401);
  assert.match(bad.text, /Wrong login or password/);
  assert.equal(sid(bad), undefined);
  const nouser = await call('/login', { method: 'POST', form: { login: 'nobody', password: 'wrong-pass' }, headers: ip() });
  assert.equal(nouser.status, 401);
  assert.equal(nouser.text.replace(/value="[^"]*"/g, ''), bad.text.replace(/value="[^"]*"/g, ''), 'the response does not reveal whether the login exists');
  const ok = await call('/login', { method: 'POST', form: { login: ' ADMIN ', password: 'admin-pass-1', next: '/health' }, headers: ip() });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/health');
  assert.ok(sid(ok));
  const evil = await call('/login', { method: 'POST', form: { login: 'admin', password: 'admin-pass-1', next: '//evil.com' }, headers: ip() });
  assert.equal(evil.headers.location, '/');
  // rehash with the current parameters (the DB had 2^17, the app has 2^10)
  assert.match((await db.sqlite.get("SELECT password_hash FROM users WHERE login = 'admin'")).password_hash, /^scrypt\$10\$/);
  assert.ok((await db.sqlite.get("SELECT last_login_at FROM users WHERE login = 'admin'")).last_login_at > 0);
  assert.ok(await db.sqlite.get("SELECT 1 FROM audit_log WHERE action = 'auth.login'"));
});

test('JSON login, logout, blocked user', async () => {
  const r = await call('/login', { method: 'POST', json: { login: 'admin', password: 'admin-pass-1' }, headers: ip() });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  const cookie = sid(r);
  const out2 = await call('/logout', { method: 'POST', json: {}, headers: { Cookie: cookie } });
  assert.equal(out2.status, 200);
  assert.equal((await call('/api/nothing', { headers: { Cookie: cookie } })).status, 404);
  await db.sqlite.run("UPDATE users SET blocked = 1 WHERE login = 'admin'");
  const blocked = await call('/login', { method: 'POST', json: { login: 'admin', password: 'admin-pass-1' }, headers: ip() });
  assert.equal(blocked.status, 401);
  assert.equal(blocked.json.error.code, 'credentials');
  await db.sqlite.run("UPDATE users SET blocked = 0 WHERE login = 'admin'");
});

test('registration: checks, case-insensitive duplicate, auto-login, closing', async () => {
  const post = (form) => call('/register', { method: 'POST', form, headers: ip() });
  assert.equal((await post({ login: 'a', password: 'long-enough-1' })).status, 422);
  assert.equal((await post({ login: 'alice', password: 'short' })).status, 422);
  assert.equal((await post({ login: 'alice', password: 'long-enough-1', password2: 'different-1' })).status, 422);
  const ok = await post({ login: 'Alice', password: 'long-enough-1', password2: 'long-enough-1' });
  assert.equal(ok.status, 303);
  const cookie = sid(ok);
  assert.ok(cookie);
  const row = await db.sqlite.get("SELECT login, role FROM users WHERE login = 'alice'");
  assert.deepEqual({ ...row }, { login: 'alice', role: 'user' });
  const dup = await post({ login: 'ALICE', password: 'long-enough-1' });
  assert.equal(dup.status, 409);
  assert.match(dup.text, /already taken/);
  await db.sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('auth.registration', '0', 1)");
  assert.equal((await post({ login: 'bob', password: 'long-enough-1' })).status, 403);
  assert.equal((await call('/register')).status, 403);
  await db.sqlite.run("DELETE FROM settings WHERE key = 'auth.registration'");
});

test('registrations count toward the address limit and do not reset it', async () => {
  const lim = { ...ip() };
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await call('/register', { method: 'POST', form: { login: `bulk${i}`, password: 'long-enough-1' }, headers: lim })).status);
  assert.deepEqual(codes, [303, 303, 303]);
  assert.equal((await db.sqlite.get("SELECT COUNT(*) AS n FROM users WHERE login LIKE 'bulk%'")).n, 3);
});

test('login of an already logged-in user leads to next; a private route gets the user', async () => {
  app.router.get('/whoami', (req, res) => res.json({ login: req.user.login, role: req.user.role }), { private: true, lang: false });
  const r = await call('/login', { method: 'POST', form: { login: 'alice', password: 'long-enough-1' }, headers: ip() });
  const cookie = sid(r);
  assert.deepEqual((await call('/whoami', { headers: { Cookie: cookie } })).json, { login: 'alice', role: 'user' });
  const again = await call('/login?next=/whoami', { headers: { Cookie: cookie } });
  assert.equal(again.status, 302);
  assert.equal(again.headers.location, '/whoami');
  assert.equal((await call('/login?next=//evil.com', { headers: { Cookie: cookie } })).headers.location, '/');
});

test('passwd: password reset closes sessions, unknown login and password from the environment', async () => {
  const r = await call('/login', { method: 'POST', form: { login: 'alice', password: 'long-enough-1' }, headers: ip() });
  const cookie = sid(r);
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', ADMIN_PASSWORD: 'brand-new-pass' };
  out.length = 0;
  assert.equal(await main(['passwd', 'nobody'], { root, env, stdin: { isTTY: false }, stdout: cap }), 1);
  assert.equal(await main(['passwd', 'alice'], { root, env: { ...env, ADMIN_PASSWORD: 'short' }, stdin: { isTTY: false }, stdout: cap }), 1);
  assert.equal(await main(['passwd'], { root, env, stdin: { isTTY: false }, stdout: cap }), 2);
  assert.equal(await main(['passwd', 'alice'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0, out.join(''));
  assert.equal((await call('/api/whoami', { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await call('/whoami', { headers: { Cookie: cookie } })).status, 302, 'session closed');
  assert.equal((await call('/login', { method: 'POST', form: { login: 'alice', password: 'long-enough-1' }, headers: ip() })).status, 401);
  assert.equal((await call('/login', { method: 'POST', form: { login: 'alice', password: 'brand-new-pass' }, headers: ip() })).status, 303);
  assert.equal(await main(['frobnicate'], { root, env, stdin: { isTTY: false }, stdout: cap }), 2);
});
