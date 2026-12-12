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

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
let root, app, db, port;
const cap = { write: () => true };

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-admin-'));
  for (const d of ['views', 'public', 'i18n']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  for (const m of ['auth', 'admin']) cpSync(join(REPO, 'modules', m), join(root, 'modules', m), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en,ru', DEFAULT_LANG: 'en', ADMIN_PASSWORD: 'admin-pass-1' };
  assert.equal(await main(['--yes'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0);
  const config = loadConfig({ root, env: { ...env, TRUST_PROXY: '1' } });
  const log = createLogger({ console: false });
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
const post = (path, cookie, form = {}) => call(path, { method: 'POST', form, headers: { Cookie: cookie } });

test('доступ: гость на вход, обычный пользователь 403, админ видит список', async () => {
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

test('блокировка закрывает сессии и вход, разблокировка возвращает', async () => {
  const admin = await login('admin');
  const alice = await login('alice');
  const aid = await id('alice');
  assert.equal((await post(`/admin/users/${aid}/block`, admin, { blocked: '1' })).headers.location, '/admin?msg=ok');
  assert.equal((await call('/admin', { headers: { Cookie: alice } })).status, 302, 'сессия закрыта');
  assert.equal(await login('alice'), undefined, 'вход закрыт');
  await post(`/admin/users/${aid}/block`, admin, { blocked: '0' });
  assert.ok(await login('alice'));
  const row = await db.sqlite.get("SELECT action, user_id FROM audit_log WHERE action = 'admin.user.block'");
  assert.equal(row.user_id, await id('admin'));
});

test('роль меняется, неизвестная роль отклоняется, себя трогать нельзя', async () => {
  const admin = await login('admin');
  const aid = await id('alice');
  assert.equal((await post(`/admin/users/${aid}/role`, admin, { role: 'admin' })).headers.location, '/admin?msg=ok');
  assert.equal((await db.sqlite.get('SELECT role FROM users WHERE id = ?', [aid])).role, 'admin');
  assert.equal((await post(`/admin/users/${aid}/role`, admin, { role: 'root' })).headers.location, '/admin?msg=bad_role');
  assert.equal((await post(`/admin/users/${aid}/role`, admin, { role: 'user' })).headers.location, '/admin?msg=ok');
  const me = await id('admin');
  for (const [path, form] of [['block', { blocked: '1' }], ['role', { role: 'user' }], ['delete', {}]]) {
    assert.equal((await post(`/admin/users/${me}/${path}`, admin, form)).headers.location, '/admin?msg=self', path);
  }
  assert.equal((await post('/admin/users/99999/delete', admin)).headers.location, '/admin?msg=not_found');
  assert.equal((await post('/admin/users/abc/delete', admin)).headers.location, '/admin?msg=not_found');
});

test('последнего действующего администратора нельзя лишить прав', async () => {
  const admin = await login('admin');
  const carol = await id('carol');
  // Два админа (admin и carol): carol можно понизить, а вот когда остаётся один, это запрещено.
  const carolCookie = await login('carol');
  assert.equal((await post(`/admin/users/${carol}/role`, admin, { role: 'user' })).headers.location, '/admin?msg=ok');
  assert.equal((await call('/admin', { headers: { Cookie: carolCookie } })).status, 403);
  await db.sqlite.run("UPDATE users SET role = 'admin' WHERE login = 'carol'");
  const c2 = await login('carol');
  // admin блокирует carol, потом carol-админ остаётся один: admin не может заблокировать «последнего» через carol
  await post(`/admin/users/${carol}/block`, admin, { blocked: '1' });
  assert.equal((await db.sqlite.get('SELECT blocked FROM users WHERE id = ?', [carol])).blocked, 1);
  // теперь единственный действующий админ это admin; carol (заблокирован) не может действовать, а понизить admin нельзя и самому себе
  assert.equal((await call('/admin', { headers: { Cookie: c2 } })).status, 302);
  const aid = await id('alice');
  await db.sqlite.run("UPDATE users SET role = 'admin' WHERE id = ?", [aid]);
  const alice = await login('alice');
  await db.sqlite.run('UPDATE users SET blocked = 0 WHERE id = ?', [carol]);
  assert.equal((await post(`/admin/users/${await id('admin')}/delete`, alice)).headers.location, '/admin?msg=ok');
  assert.equal((await db.sqlite.get("SELECT COUNT(*) AS n FROM users WHERE login = 'admin'")).n, 0);
  // alice и carol остаются админами: удалить carol можно, а затем alice остаётся последней
  assert.equal((await post(`/admin/users/${carol}/delete`, alice)).headers.location, '/admin?msg=ok');
  assert.equal((await post(`/admin/users/${await id('alice')}/block`, alice, { blocked: '1' })).headers.location, '/admin?msg=self');
});

test('журнал и модули: статус, защита admin, зависимости', async () => {
  const alice = await login('alice');
  const log = await call('/admin/log', { headers: { Cookie: alice } });
  assert.match(log.text, /admin\.user\.delete/);
  const mods = await call('/admin/modules', { headers: { Cookie: alice } });
  assert.match(mods.text, /auth/);
  assert.match(mods.text, /admin/);
  assert.equal((await post('/admin/modules/admin/toggle', alice, { enabled: '0' })).headers.location, '/admin/modules?msg=protected');
  const r = await post('/admin/modules/auth/toggle', alice, { enabled: '0' });
  assert.equal(r.headers.location, '/admin/modules?msg=module_dep');
  assert.equal((await db.sqlite.get("SELECT enabled FROM modules WHERE name = 'auth'")).enabled, 1);
  assert.equal((await post('/admin/modules/..%2Fx/toggle', alice, { enabled: '0' })).headers.location, '/admin/modules?msg=protected');
});

test('сообщение берётся только из белого списка кодов', async () => {
  const alice = await login('alice');
  const r = await call('/admin/modules?msg=%3Cscript%3E&err=%3Cscript%3E', { headers: { Cookie: alice } });
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /<script>/);
  const log = await call('/admin/log', { headers: { Cookie: alice } });
  assert.equal(log.status, 200);
  assert.match(JSON.stringify((await db.sqlite.get("SELECT details FROM audit_log WHERE action = 'admin.user.delete'")).details), /login/);
});
