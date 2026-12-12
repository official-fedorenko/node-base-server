import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';
import { createRouter } from '../core/router.js';
import { resolveRequest, localizedPath, cookieValue } from '../core/lang.js';
import { buildHead, robotsTxt, buildSitemaps, collectEntries } from '../core/seo.js';

const cfg = (env = {}) => loadConfig({ root: 'x', file: null, env: { SESSION_SECRET: 'x', SITE_URL: 'https://example.com', LANGS: 'lt,en,ru', DEFAULT_LANG: 'lt', ...env }, requireSecret: false });

// ---- prefix table -------------------------------------------------------------------------
function table() {
  const router = createRouter();
  const h = () => {};
  router.get('/about', h, { public: true });
  router.get('/only-en', h, { langs: ['en'] });
  router.post('/form', h);
  router.get('/login', h, { lang: false });
  router.get('/admin', h, { lang: false });
  router.get('/api/ping', h);
  router.get('/health', h, { lang: false });
  return router;
}
const run = (method, pathname, over = {}) => resolveRequest({ method, pathname, config: cfg(), router: table(), ...over });

test('language prefix: table from the specification', () => {
  assert.deepEqual(run('GET', '/en/about'), { type: 'pass', lang: 'en', path: '/about', prefixed: true });
  assert.deepEqual(run('GET', '/en'), { type: 'pass', lang: 'en', path: '/', prefixed: true });
  assert.deepEqual(run('GET', '/en/'), { type: 'redirect', status: 301, location: '/en' });
  assert.deepEqual(run('POST', '/en/form/'), { type: 'redirect', status: 308, location: '/en/form' });
  assert.deepEqual(run('GET', '/en/about/', { search: '?a=1' }), { type: 'redirect', status: 301, location: '/en/about?a=1' });
  assert.deepEqual(run('GET', '/about'), { type: 'redirect', status: 301, location: '/lt/about' });
  assert.deepEqual(run('GET', '/about', { search: '?x=1' }).location, '/lt/about?x=1');
  assert.equal(run('POST', '/form').type, 'notfound');
  assert.equal(run('GET', '/xx/about').type, 'pass'); // unknown prefix: no route, 404 follows
  assert.deepEqual(run('GET', '/'), { type: 'redirect', status: 302, location: '/lt' });
  assert.deepEqual(run('GET', '/ru/login'), { type: 'redirect', status: 301, location: '/login' });
  assert.equal(run('POST', '/ru/login').type, 'notfound');
  assert.deepEqual(run('GET', '/login', { cookie: 'a=1; lang=ru' }), { type: 'pass', lang: 'ru', path: '/login' });
  assert.deepEqual(run('GET', '/login', { cookie: 'lang=zz' }), { type: 'pass', lang: 'lt', path: '/login' });
  assert.equal(run('GET', '/health').type, 'pass');
  assert.equal(run('GET', '/api/ping').type, 'pass');
  assert.equal(run('GET', '/en/api/ping').type, 'notfound');
  assert.equal(run('GET', '/css/app.css').type, 'pass');
});

test('language prefix: route langs, open redirect, single language', () => {
  assert.equal(run('GET', '/ru/only-en').type, 'notfound');
  assert.equal(run('GET', '/en/only-en').type, 'pass');
  assert.equal(run('GET', '/only-en').location, '/en/only-en');
  assert.equal(run('GET', '//evil.com/').type, 'pass'); // no prefix and no route
  assert.equal(run('GET', '/ru//evil.com').type, 'notfound');
  assert.equal(run('GET', '/ru/\\evil.com').type, 'notfound');
  assert.equal(run('GET', '/ru/login/', {}).location, '/ru/login');
  const single = cfg({ LANGS: 'en', DEFAULT_LANG: 'en' });
  assert.deepEqual(run('GET', '/about', { config: single }), { type: 'pass', lang: 'en', path: '/about' });
  assert.deepEqual(run('GET', '/', { config: single }), { type: 'pass', lang: 'en', path: '/' });
  assert.equal(localizedPath(cfg(), 'ru', '/'), '/ru');
  assert.equal(localizedPath(single, 'en', '/a'), '/a');
  assert.equal(cookieValue('a=b; lang=en', 'lang'), 'en');
});

// ---- SEO ----------------------------------------------------------------------------------------
test('head: title, description, canonical, hreflang and x-default, escaping', () => {
  const head = buildHead(cfg(), { lang: 'en', path: '/about', title: 'A "B" <x>', description: 'd', langs: ['lt', 'en'] });
  assert.match(head, /<title>A &quot;B&quot; &lt;x&gt;<\/title>/);
  assert.match(head, /<link rel="canonical" href="https:\/\/example\.com\/en\/about">/);
  assert.match(head, /hreflang="lt" href="https:\/\/example\.com\/lt\/about"/);
  assert.match(head, /hreflang="x-default" href="https:\/\/example\.com\/lt\/about"/);
  assert.ok(!head.includes('hreflang="ru"'));
  const noDefault = buildHead(cfg(), { lang: 'en', path: '/', langs: ['en', 'ru'] });
  assert.ok(!noDefault.includes('x-default'));
  assert.match(noDefault, /canonical" href="https:\/\/example\.com\/en"/);
  const plain = buildHead(cfg(), { lang: 'lt', path: '/login', localized: false });
  assert.ok(!plain.includes('hreflang'));
  assert.match(plain, /href="https:\/\/example\.com\/login"/);
  assert.ok(!buildHead(cfg({ LANGS: 'en', DEFAULT_LANG: 'en' }), { lang: 'en', path: '/a' }).includes('hreflang'));
});

test('robots.txt and sitemap: xhtml:link, providers, bad entries, an index with a large number of URLs', async () => {
  assert.equal(robotsTxt(cfg()), 'User-agent: *\nDisallow: /api/\n\nSitemap: https://example.com/sitemap.xml\n');
  const router = table();
  const log = { errors: [], error(m) { this.errors.push(m); } };
  const entries = await collectEntries(cfg(), router.routes(), [
    async () => [{ path: '/news/1?a=1&b=2', lastmod: '2026-01-02', langs: ['en'] }],
    async () => [{ path: '//evil' }],
    () => { throw new Error('db'); },
  ], log);
  assert.equal(log.errors.length, 2); // a bad path and a provider failure do not take down the rest
  const { files, index } = buildSitemaps(cfg(), entries);
  assert.equal(index, null);
  assert.match(files[0], /<loc>https:\/\/example\.com\/lt\/about<\/loc>/);
  assert.match(files[0], /hreflang="x-default" href="https:\/\/example\.com\/lt\/about"\/>/);
  assert.match(files[0], /<loc>https:\/\/example\.com\/en\/news\/1\?a=1&amp;b=2<\/loc>/);
  assert.match(files[0], /<lastmod>2026-01-02<\/lastmod>/);
  assert.ok(!files[0].includes('/ru/news'));
  // many URLs: an index and several files
  const many = Array.from({ length: 30_000 }, (_, i) => ({ path: `/p/${i}` }));
  const big = buildSitemaps(cfg({ LANGS: 'en,ru', DEFAULT_LANG: 'en' }), many);
  assert.equal(big.files.length, 2);
  assert.match(big.index, /<loc>https:\/\/example\.com\/sitemap-2\.xml<\/loc>/);
  const single = buildSitemaps(cfg({ LANGS: 'en', DEFAULT_LANG: 'en' }), [{ path: '/a' }]);
  assert.ok(!single.files[0].includes('xhtml:link'));
});

// ---- over HTTP ---------------------------------------------------------------------------------
let root, app, base;
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-site-'));
  for (const d of ['views/layouts', 'i18n', 'public']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'views/layouts/main.html'), '<!doctype html><html lang="{{lang}}"><head>{{head}}</head><body>{{@content}}{{#each langs}}<a href="{{url}}">{{code}}</a>{{/each}}</body></html>');
  writeFileSync(join(root, 'views/about.html'), `{{layout 'main'}}<h1>{{t 'about.title'}}</h1><p>{{t 'hello' name=user}}</p>`);
  writeFileSync(join(root, 'i18n/lt.json'), JSON.stringify({ 'about.title': 'Apie', hello: 'Labas, {name}' }));
  writeFileSync(join(root, 'i18n/en.json'), JSON.stringify({ 'about.title': 'About' }));
  const config = loadConfig({ root, file: null, env: { PORT: '0', SITE_URL: 'https://example.com', LANGS: 'lt,en', DEFAULT_LANG: 'lt' }, requireSecret: false });
  app = createApp({ config, log: createLogger({ console: false }) });
  app.router.get('/about', (req, res) => app.render(req, res, 'about', { title: 'Apie mus', user: '<b>x</b>' }), { public: true });
  app.router.get('/login', (req, res) => app.render(req, res, 'about', { title: 'Login', user: 'u' }), { lang: false });
  app.addSitemapProvider(() => [{ path: '/dyn' }]);
  await app.initI18n();
  const { port } = await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
});
after(async () => { await app.close({ grace: 100 }); rmSync(root, { recursive: true, force: true }); });

const get = (path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const req = http.request(base + path, { method, headers }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});

test('server: page in the prefix language, translation, fallback, head and switcher', async () => {
  const lt = await get('/lt/about');
  assert.equal(lt.status, 200);
  assert.match(lt.body, /<h1>Apie<\/h1>/);
  assert.match(lt.body, /Labas, &lt;b&gt;x&lt;\/b&gt;/); // the parameter is escaped
  assert.match(lt.body, /<title>Apie mus<\/title>/);
  assert.match(lt.body, /hreflang="en" href="https:\/\/example\.com\/en\/about"/);
  assert.match(lt.body, /<a href="\/en\/about">en<\/a>/);
  assert.equal(lt.headers['content-language'], 'lt');
  const en = await get('/en/about');
  assert.match(en.body, /<h1>About<\/h1>/);
  assert.match(en.body, /Labas, /); // no en translation: lt is used
  assert.equal((await get('/lt/about', {}, 'HEAD')).body, '');
});

test('server: redirects, lang:false page, service paths', async () => {
  const r = await get('/about?x=1');
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, '/lt/about?x=1');
  assert.equal((await get('/')).headers.location, '/lt');
  assert.equal((await get('/en/')).headers.location, '/en');
  assert.equal((await get('/xx/about')).status, 404);
  const login = await get('/login', { cookie: 'lang=en' });
  assert.match(login.body, /<h1>About<\/h1>/);
  assert.ok(!login.body.includes('hreflang'));
  assert.equal((await get('/en/login')).headers.location, '/login');
  const robots = await get('/robots.txt');
  assert.match(robots.body, /Disallow: \/api\//);
  const map = await get('/sitemap.xml');
  assert.equal(map.status, 200);
  assert.match(map.headers['content-type'], /xml/);
  assert.match(map.body, /\/lt\/about/);
  assert.match(map.body, /\/en\/dyn/);
  assert.equal((await get('/sitemap-1.xml')).status, 404); // no index
  assert.equal((await get('/sitemap-0.xml')).status, 404);
});

test('review 6c: static files without a prefix, a single sitemap recompute, provider entries whole, langs outside LANGS, POST to /', async () => {
  writeFileSync(join(root, 'public/hello.txt'), 'hi');
  assert.equal((await get('/hello.txt')).status, 200);
  assert.equal((await get('/en/hello.txt')).status, 404);
  assert.equal((await get('/', {}, 'POST')).status, 404);
  const router = createRouter();
  router.get('/de-only', () => {}, { langs: ['de'] });
  assert.equal(resolveRequest({ method: 'GET', pathname: '/de-only', config: cfg(), router }).type, 'pass');
  assert.equal(resolveRequest({ method: 'GET', pathname: '/en/de-only', config: cfg(), router }).type, 'pass');
  let calls = 0;
  const log = { error() {} };
  const part = await collectEntries(cfg(), [], [async () => { calls++; return [{ path: '/ok1' }, { path: '/bad path' }]; }, async () => [{ path: '/привет' }]], log);
  assert.deepEqual(part.map((e) => e.path), ['/%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82']);
  void calls;
});

test('review 6c: parallel sitemap requests call the provider once', async () => {
  let calls = 0;
  const config = loadConfig({ root: 'x', file: null, env: { PORT: '0', SITE_URL: 'https://example.com', LANGS: 'en' }, requireSecret: false });
  const a = createApp({ config, log: createLogger({ console: false }) });
  a.addSitemapProvider(async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return [{ path: '/x' }]; });
  const { port } = await a.listen(0, '127.0.0.1');
  const fetchMap = () => new Promise((resolve) => http.get(`http://127.0.0.1:${port}/sitemap.xml`, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }));
  assert.deepEqual(await Promise.all(Array.from({ length: 10 }, fetchMap)), Array(10).fill(200));
  assert.equal(calls, 1);
  await a.close({ grace: 100 });
});
