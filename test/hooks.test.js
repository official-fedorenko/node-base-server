import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';

// Core hooks used by the pages module: the home page handler, the fallback handler (pages without a route), routePaths, adminLinks.
let root, app, port;
const seen = [];

const start = async (env) => {
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1', ...env } });
  const a = createApp({ config, log: createLogger({ console: false }) });
  return { a, port: (await a.listen(0, '127.0.0.1')).port };
};
const call = (p, path, { method = 'GET' } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ port: p, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('error', reject);
  req.end();
});

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-hooks-'));
  mkdirSync(join(root, 'public'));
  writeFileSync(join(root, 'public', 'logo.png'), 'png');
  ({ a: app, port } = await start({ LANGS: 'en,ru', DEFAULT_LANG: 'en' }));
  app.router.get('/shop', (req, res) => res.json({ route: 'shop' }));
  app.router.get('/login', (req, res) => res.json({ route: 'login' }), { lang: false });
});
after(async () => {
  await app.close({ grace: 100 });
  rmSync(root, { recursive: true, force: true });
});

test('hooks reject non-functions', () => {
  assert.throws(() => app.setHomeHandler('x'), TypeError);
  assert.throws(() => app.addFallbackHandler(null), TypeError);
});

test('the fallback handler: only prefixed GET and HEAD paths without a route; routes and static files win', async () => {
  app.addFallbackHandler((req, res) => {
    seen.push(`${req.method} ${req.lang} ${req.path}`);
    if (req.path !== '/hello') return false;
    res.json({ page: 'hello', lang: req.lang });
    return true;
  });
  const r = await call(port, '/ru/hello');
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text), { page: 'hello', lang: 'ru' });
  assert.equal((await call(port, '/en/hello', { method: 'HEAD' })).status, 200);
  assert.equal((await call(port, '/en/other')).status, 404, 'the handler said no');
  assert.equal((await call(port, '/en/hello', { method: 'POST' })).status, 404, 'not for POST');
  seen.length = 0;
  assert.equal((await call(port, '/hello')).status, 404, 'an unprefixed path is never offered');
  assert.equal((await call(port, '/logo.png')).status, 200, 'static files are served first');
  assert.equal((await call(port, '/en/shop')).status, 200, 'a route is served by the route');
  assert.equal(JSON.parse((await call(port, '/en/shop')).text).route, 'shop');
  assert.equal((await call(port, '/login')).status, 200);
  assert.equal((await call(port, '/en/login')).status, 301);
  assert.equal((await call(port, '/en/health')).status, 301);
  assert.deepEqual(seen, [], 'the handler was not asked for any of these');
});

test('with one language the fallback also serves unprefixed paths, after static files', async () => {
  const one = await start({ LANGS: 'en' });
  one.a.router.get('/shop', (req, res) => res.json({ route: 'shop' }));
  one.a.addFallbackHandler((req, res) => { if (req.path !== '/hello') return false; res.json({ page: 'hello' }); return true; });
  try {
    assert.equal(JSON.parse((await call(one.port, '/hello')).text).page, 'hello');
    assert.equal(JSON.parse((await call(one.port, '/shop')).text).route, 'shop');
    assert.equal((await call(one.port, '/logo.png')).status, 200);
    assert.equal((await call(one.port, '/nope')).status, 404);
  } finally { await one.a.close({ grace: 100 }); }
});

test('routePaths and adminLinks', () => {
  assert.ok(app.routePaths().includes('/shop'));
  assert.ok(app.routePaths().includes('/health'));
  assert.deepEqual(app.adminLinks, []);
  app.adminLinks.push({ href: '/admin/x', key: 'x.nav' });
  assert.equal(app.adminLinks.length, 1);
});

test('the home handler takes over / (language prefixed) when it returns true', async () => {
  app.setHomeHandler((req, res) => { res.json({ home: 'custom', lang: req.lang }); return true; });
  assert.deepEqual(JSON.parse((await call(port, '/ru')).text), { home: 'custom', lang: 'ru' });
  assert.equal((await call(port, '/')).status, 302, 'the redirect of / is unchanged');
});
