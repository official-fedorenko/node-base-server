import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';
import { openDatabases } from '../core/db/index.js';
import { createPasswordHasher } from '../core/password.js';
import { createLoginLimiter, ipKey } from '../core/loginlimit.js';
import { checkCsrf } from '../core/csrf.js';
import { clientIp, isSecure } from '../core/request.js';

const fast = { log2N: 10, concurrency: 2, maxQueue: 4 };

test('пароль: хэш, проверка, формат и параметры из строки', async () => {
  const h = createPasswordHasher(fast);
  const hash = await h.hash('секрет-123');
  assert.match(hash, /^scrypt\$10\$8\$1\$[\w-]+\$[\w-]+$/);
  assert.equal(await h.verify('секрет-123', hash), true);
  assert.equal(await h.verify('другой', hash), false);
  assert.notEqual(hash, await h.hash('секрет-123'), 'соль разная');
  // хэш, созданный с другими параметрами, проверяется по параметрам из строки
  const other = createPasswordHasher({ log2N: 11 });
  assert.equal(await other.verify('секрет-123', hash), true);
  assert.equal(other.needsRehash(hash), true);
  assert.equal(h.needsRehash(hash), false);
});

test('пароль: подделанные и испорченные строки не проходят и не едят память', async () => {
  const h = createPasswordHasher(fast);
  for (const bad of [undefined, null, '', 'x', 'scrypt$25$8$1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAA', 'scrypt$10$64$1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAA',
    'scrypt$10$8$1$%%%$%%%', 'bcrypt$10$8$1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAA', 'scrypt$20$16$1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAA']) {
    assert.equal(await h.verify('pw', bad), false, String(bad));
  }
  assert.equal(await h.verify('', await h.hash('a')), false);
  assert.equal(await h.verify('x'.repeat(2000), await h.hash('a')), false);
  await assert.rejects(h.hash(''), (e) => e.status === 400);
  await assert.rejects(h.hash('x'.repeat(2000)), (e) => e.status === 400);
});

test('пароль: очередь ограничена и отвечает 503', async () => {
  const h = createPasswordHasher({ log2N: 14, concurrency: 1, maxQueue: 1 });
  const results = await Promise.allSettled([h.hash('a'), h.hash('b'), h.hash('c'), h.hash('d')]);
  assert.ok(results.some((r) => r.status === 'rejected' && r.reason.status === 503));
  assert.ok(results.filter((r) => r.status === 'fulfilled').length >= 2);
  assert.ok((await h.hash('after')).startsWith('scrypt$'), 'очередь освободилась');
});

test('лимит входа: адрес, очередь по логину, успех сбрасывает', async () => {
  let t = 1000;
  const lim = createLoginLimiter({ ipMax: 3, loginFree: 1, delayStep: 40, delayMax: 100, windowMs: 1000, now: () => t });
  const time = async (fn) => { const s = Date.now(); await fn(); return Date.now() - s; };
  const g1 = lim.begin('1.1.1.1');
  assert.ok(await time(() => g1.login('Bob')) < 25);
  const g2 = lim.begin('1.1.1.1');
  assert.ok(await time(() => g2.login(' bob ')) < 25, 'loginFree=1: вторая без ожидания');
  const g3 = lim.begin('1.1.1.1');
  assert.ok(await time(() => g3.login('BOB')) >= 35, 'третья ждёт интервал после второй');
  assert.throws(() => lim.begin('1.1.1.1'), (e) => e.status === 429 && Number(e.headers['Retry-After']) >= 1);
  assert.doesNotThrow(() => lim.begin('2.2.2.2'), 'другой адрес не затронут');
  t += 1500;
  const g4 = lim.begin('1.1.1.1');
  const g5 = lim.begin('1.1.1.1');
  await g4.login('bob'); g4.succeed();
  assert.ok(await time(() => g5.login('bob')) < 25, 'после успеха очередь пуста');
});

test('лимит входа: параллельные попытки по одному логину выстраиваются в очередь, блокировки нет', async () => {
  const lim = createLoginLimiter({ ipMax: 1000, loginFree: 0, delayStep: 30, delayMax: 30, maxWait: 10_000 });
  const s = Date.now();
  const done = [];
  await Promise.all(Array.from({ length: 6 }, (_, i) => lim.begin('7.7.7.' + i).login('victim').then(() => done.push(Date.now() - s))));
  assert.ok(Math.max(...done) >= 120, 'шесть попыток растянулись во времени: ' + done);
  await lim.begin('8.8.8.8').login('victim'); // правильный пользователь не получает 429
  const q = createLoginLimiter({ ipMax: 1000, loginFree: 0, delayStep: 100, delayMax: 100, maxWait: 150 });
  const res = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => q.begin('6.6.6.' + i).login('v')));
  assert.ok(res.some((r) => r.status === 'rejected' && r.reason.status === 429), 'очередь длиннее maxWait: 429');
});

test('лимит входа: IPv6 считается по сети /64', () => {
  const lim = createLoginLimiter({ ipMax: 2 });
  lim.begin('2001:db8:1:2:aaaa::1'); lim.begin('2001:db8:1:2:bbbb::2');
  assert.throws(() => lim.begin('2001:0db8:0001:0002:cccc:0:0:3'), (e) => e.status === 429);
  assert.doesNotThrow(() => lim.begin('2001:db8:1:3::1'));
  assert.equal(ipKey('::1'), '0:0:0:0::/64');
  assert.equal(ipKey('::ffff:cb00:7105'), '203.0.113.5');
  const g = createLoginLimiter({ ipMax: 3 }).begin('3.3.3.3');
  g.succeed(); g.succeed(); // повтор ничего не делает
});

test('пароль: проверка несуществующего хэша по времени как настоящая', async () => {
  const h = createPasswordHasher({ log2N: 14 });
  const real = await h.hash('pw');
  const time = async (fn) => { const t = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
  await h.verify('pw', undefined); // прогрев фиктивного хэша
  const a = await time(() => h.verify('x', real));
  const b = await time(() => h.verify('x', undefined));
  assert.ok(b > a * 0.4, `undefined ${b} мс, реальный ${a} мс`);
});

const cfg = (env = {}) => loadConfig({ root: 'x', file: null, env: { PORT: '3000', SITE_URL: 'https://example.com', ...env } });
const rq = (headers, socket = {}) => ({ headers, socket });

test('CSRF: Sec-Fetch-Site, Origin, Referer, Host', () => {
  const c = cfg();
  assert.equal(checkCsrf(rq({ 'sec-fetch-site': 'same-origin' }), c).ok, true);
  assert.equal(checkCsrf(rq({ 'sec-fetch-site': 'cross-site', origin: 'https://example.com' }), c).ok, false);
  assert.equal(checkCsrf(rq({ origin: 'https://example.com' }), c).ok, true);
  assert.equal(checkCsrf(rq({ origin: 'http://example.com' }), c).ok, false, 'схема важна');
  assert.equal(checkCsrf(rq({ origin: 'https://example.com:8443' }), c).ok, false, 'порт важен');
  assert.equal(checkCsrf(rq({ origin: 'https://evil.com' }), c).ok, false);
  assert.equal(checkCsrf(rq({ origin: 'null', referer: 'https://example.com/x' }), c).ok, false);
  assert.equal(checkCsrf(rq({ referer: 'https://example.com/page?a=1' }), c).ok, true);
  assert.equal(checkCsrf(rq({ referer: 'https://example.com.evil.com/' }), c).ok, false);
  assert.equal(checkCsrf(rq({}), c).ok, false, 'без Origin и Referer отклоняется');
  assert.equal(checkCsrf(rq({ origin: 'мусор' }), c).ok, false);
  assert.equal(checkCsrf(rq({ 'sec-fetch-site': 'same-site', origin: 'https://sub.example.com' }), c).ok, false);
  // production: Host не доверяем, кроме localhost
  const prod = cfg({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(32) });
  assert.equal(checkCsrf(rq({ origin: 'http://evil.example', host: 'evil.example' }), prod).ok, false);
  assert.equal(checkCsrf(rq({ origin: 'http://localhost:3000', host: 'localhost:3000' }), prod).ok, true);
  // локальная разработка: источник совпадает с Host
  const dev = cfg({ SITE_URL: 'http://localhost:3000' });
  assert.equal(checkCsrf(rq({ origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' }), dev).ok, true);
  assert.equal(checkCsrf(rq({ origin: 'http://127.0.0.1:3000', host: 'localhost:3000' }), dev).ok, false);
});

test('адрес клиента и HTTPS: прокси учитываются только при TRUST_PROXY', () => {
  const sock = { remoteAddress: '::ffff:10.0.0.1' };
  assert.equal(clientIp(rq({ 'x-forwarded-for': '6.6.6.6' }, sock), cfg()), '10.0.0.1');
  assert.equal(clientIp(rq({ 'x-forwarded-for': '6.6.6.6, 5.5.5.5' }, sock), cfg({ TRUST_PROXY: '1' })), '5.5.5.5');
  assert.equal(clientIp(rq({ 'x-forwarded-for': '6.6.6.6, 5.5.5.5' }, sock), cfg({ TRUST_PROXY: '2' })), '6.6.6.6');
  assert.equal(clientIp(rq({}, sock), cfg({ TRUST_PROXY: '1' })), '10.0.0.1');
  assert.equal(clientIp(rq({ 'x-forwarded-for': 'unknown' }, sock), cfg({ TRUST_PROXY: '1' })), '10.0.0.1');
  assert.equal(clientIp(rq({ 'x-forwarded-for': '1.2.3.4:5678' }, sock), cfg({ TRUST_PROXY: '1' })), '1.2.3.4');
  assert.equal(clientIp(rq({ 'x-forwarded-for': '[2001:db8::1]:443' }, sock), cfg({ TRUST_PROXY: '1' })), '2001:db8::1');
  assert.equal(isSecure(rq({ 'x-forwarded-proto': 'https' }, sock), cfg()), false);
  assert.equal(isSecure(rq({ 'x-forwarded-proto': 'https' }, sock), cfg({ TRUST_PROXY: '1' })), true);
  assert.equal(isSecure(rq({}, sock), cfg({ COOKIE_SECURE: 'true' })), true);
  assert.equal(isSecure(rq({ 'x-forwarded-proto': 'http' }, sock), cfg({ TRUST_PROXY: '1', COOKIE_SECURE: 'true' })), true);
});

// --- интеграция -----------------------------------------------------------------------------
let root, app, port, db;
const users = new Map([[1, { id: 1, role: 'user' }], [2, { id: 2, role: 'admin' }], [3, { id: 3, role: 'user', blocked: true }]]);

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-sec-'));
  const config = loadConfig({ root, file: null, env: { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en,ru', DEFAULT_LANG: 'en', TRUST_PROXY: '1' } });
  const log = createLogger({ console: false });
  db = await openDatabases(config, log);
  app = createApp({ config, log, db, passwordOptions: fast, loginLimitOptions: { ipMax: 6, loginFree: 100 } });
  app.setUserLoader(async (id) => users.get(id));
  const r = app.router;
  r.get('/me', (req, res) => res.json({ id: req.user.id }), { private: true, lang: false });
  r.get('/page', (req, res) => res.json({ ok: 1 }), { private: true, lang: false });
  r.get('/adm', (req, res) => res.json({ ok: 1 }), { roles: ['admin'], lang: false });
  r.get('/api/me', (req, res) => res.json({ id: req.user.id }), { private: true });
  r.post('/login', async (req, res) => {
    const id = Number(req.body?.id);
    if (!users.has(id) || req.body.pw !== 'ok') return res.json({ error: 'bad' }, 401);
    await app.createSession(req, res, id);
    req.loginSucceeded();
    res.json({ ok: 1 });
  }, { lang: false, loginLimit: true });
  r.post('/soft', (req, res) => res.json({ error: 'bad password' }), { lang: false, loginLimit: 'email' });
  r.post('/logout', async (req, res) => { await app.destroySession(req, res); res.json({ ok: 1 }); }, { lang: false });
  r.post('/data', (req, res) => res.json(req.body ?? null), { lang: false });
  r.get('/hello', (req, res) => res.json({ lang: req.lang }), { public: true });
  port = (await app.listen(0, '127.0.0.1')).port;
});

after(async () => {
  await app.close({ grace: 100 });
  rmSync(root, { recursive: true, force: true });
});

const J = { 'Content-Type': 'application/json' };
const call = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { ...(data !== undefined ? { 'Content-Length': Buffer.byteLength(data), ...J } : {}), ...headers } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: text.startsWith('{') ? JSON.parse(text) : null }));
  });
  req.on('error', reject);
  req.end(data);
});
const same = { 'Sec-Fetch-Site': 'same-origin' };
const cookieOf = (r) => (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='))?.split(';')[0];
const login = async (id, extra = {}) => cookieOf(await call('/login', { method: 'POST', body: { id, pw: 'ok' }, headers: { ...same, ...extra } }));

test('закрытые страницы: гость получает редирект на /login?next=, API и не-GET: 401', async () => {
  const r = await call('/page?x=1');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, '/login?next=' + encodeURIComponent('/page?x=1'));
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  assert.equal((await call('/api/me')).status, 401);
  assert.equal((await call('/me', { headers: { Accept: 'application/json' } })).status, 302);
  assert.equal((await call('/adm')).status, 302);
});

test('вход: cookie HttpOnly и SameSite, токен в базе хэширован, доступ к закрытому', async () => {
  const r = await call('/login', { method: 'POST', body: { id: 1, pw: 'ok' }, headers: same });
  assert.equal(r.status, 200);
  const raw = r.headers['set-cookie'].find((c) => c.startsWith('sid='));
  assert.match(raw, /; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
  assert.doesNotMatch(raw, /Secure/);
  const token = raw.split(';')[0].slice(4);
  assert.equal(token.length, 43);
  const rows = await db.sqlite.all('SELECT token_hash FROM sessions');
  assert.ok(rows.length >= 1 && rows.every((x) => x.token_hash !== token && /^[0-9a-f]{64}$/.test(x.token_hash)));
  const me = await call('/me', { headers: { Cookie: `sid=${token}` } });
  assert.deepEqual(me.json, { id: 1 });
  assert.equal((await call('/api/me', { headers: { Cookie: `sid=${token}` } })).json.id, 1);
});

test('роли: обычному пользователю 403, админу можно', async () => {
  const user = await login(1);
  const admin = await login(2);
  assert.equal((await call('/adm', { headers: { Cookie: user } })).status, 403);
  assert.equal((await call('/adm', { headers: { Cookie: admin } })).status, 200);
});

test('заблокированный, удалённый пользователь и мусорный cookie не проходят', async () => {
  const c = await login(3);
  assert.equal((await call('/api/me', { headers: { Cookie: c } })).status, 401);
  const c1 = await login(1);
  users.delete(1);
  assert.equal((await call('/api/me', { headers: { Cookie: c1 } })).status, 401);
  users.set(1, { id: 1, role: 'user' });
  assert.equal((await call('/api/me', { headers: { Cookie: 'sid=' + 'A'.repeat(43) } })).status, 401);
  assert.equal((await call('/api/me', { headers: { Cookie: 'sid=abc' } })).status, 401);
});

test('вход создаёт новый токен и убирает старый (фиксация сессии), выход удаляет сессию', async () => {
  const a = await login(1);
  const b = cookieOf(await call('/login', { method: 'POST', body: { id: 1, pw: 'ok' }, headers: { ...same, Cookie: a } }));
  assert.notEqual(a, b);
  assert.equal((await call('/api/me', { headers: { Cookie: a } })).status, 401, 'старый токен мёртв');
  assert.equal((await call('/api/me', { headers: { Cookie: b } })).status, 200);
  const out = await call('/logout', { method: 'POST', headers: { ...same, Cookie: b } });
  assert.match(out.headers['set-cookie'][0], /^sid=; .*Max-Age=0/);
  assert.equal((await call('/api/me', { headers: { Cookie: b } })).status, 401);
});

test('просроченная сессия не работает; destroyUserSessions закрывает все', async () => {
  const a = await login(1);
  await db.sqlite.run('UPDATE sessions SET expires_at = ?', [Date.now() - 1]);
  assert.equal((await call('/api/me', { headers: { Cookie: a } })).status, 401);
  const x = await login(1);
  const y = await login(1);
  await app.destroyUserSessions(1);
  assert.equal((await call('/api/me', { headers: { Cookie: x } })).status, 401);
  assert.equal((await call('/api/me', { headers: { Cookie: y } })).status, 401);
});

test('CSRF на маршрутах: без Origin 403 до чтения тела, чужой Origin 403, свой пропускается', async () => {
  assert.equal((await call('/data', { method: 'POST', body: { a: 1 } })).status, 403);
  assert.equal((await call('/data', { method: 'POST', body: { a: 1 }, headers: { Origin: 'https://evil.com' } })).status, 403);
  assert.equal((await call('/data', { method: 'POST', body: { a: 1 }, headers: { Origin: 'http://localhost:1' } })).status, 200);
  assert.equal((await call('/data', { method: 'POST', body: { a: 1 }, headers: { Referer: 'http://localhost:1/x' } })).status, 200);
  // битое тело при чужом Origin даёт 403, а не 400: тело не читается
  assert.equal((await call('/data', { method: 'POST', body: '{{{', headers: { Origin: 'https://evil.com' } })).status, 403);
  const r = await call('/data', { method: 'POST', body: { a: 1 }, headers: { Accept: 'application/json' } });
  assert.equal(r.json.error.code, 'csrf');
});

test('лимит входа в ядре: после исчерпания 429 с Retry-After, успехи не копят счётчик', async () => {
  const fails = [];
  for (let i = 0; i < 7; i++) fails.push(await call('/login', { method: 'POST', body: { id: 99, pw: 'no', login: 'x' + i }, headers: { ...same, 'X-Forwarded-For': '5.5.5.5' } }));
  assert.deepEqual(fails.map((r) => r.status), [401, 401, 401, 401, 401, 401, 429]);
  assert.ok(Number(fails[6].headers['retry-after']) >= 1);
});

test('лимит: ответ 200 с ошибкой не считается успехом (попытки копятся)', async () => {
  const out = [];
  for (let i = 0; i < 8; i++) out.push((await call('/soft', { method: 'POST', body: { email: 'a@b' }, headers: { ...same, 'X-Forwarded-For': '1.2.3.4' } })).status);
  assert.deepEqual(out, [200, 200, 200, 200, 200, 200, 429, 429]);
});

test('закрытые страницы не кэшируются', async () => {
  const r = await call('/page');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.headers.vary, /Cookie/);
});

test('cookie lang не ставится на 404', async () => {
  const r = await call('/ru/net-takoj');
  assert.equal(r.status, 404);
  assert.equal(r.headers['set-cookie'], undefined);
});

test('язык: страница с префиксом запоминает язык в cookie lang', async () => {
  const r = await call('/ru/hello');
  assert.equal(r.status, 200);
  assert.match(r.headers['set-cookie'].find((c) => c.startsWith('lang=')), /^lang=ru; Path=\/; Max-Age=\d+; SameSite=Lax$/);
  assert.equal((await call('/ru/hello', { headers: { Cookie: 'lang=ru' } })).headers['set-cookie'], undefined);
});

test('журнал действий: app.audit пишет строку', async () => {
  await app.audit({ userId: 2, action: 'test.action', target: 'x', details: { a: 1 } });
  const row = await db.sqlite.get("SELECT * FROM audit_log WHERE action = 'test.action'");
  assert.equal(row.user_id, 2);
  assert.deepEqual(JSON.parse(row.details), { a: 1 });
});
