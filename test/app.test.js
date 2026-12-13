import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';
import { HttpError } from '../core/errors.js';

let root, app, port;
const hookCalls = [];

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-app-'));
  mkdirSync(join(root, 'public'));
  writeFileSync(join(root, 'public', 'hello.txt'), 'hi');
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1' } });
  app = createApp({ config, log: createLogger({ console: false }) });
  app.router.get('/users/:id', (req, res) => res.json({ id: req.params.id, q: req.query }));
  app.router.post('/echo', (req, res) => res.json(req.body), { bodyLimit: 50 });
  app.router.get('/boom', () => { throw new Error('secret'); });
  app.router.get('/secret', (req, res) => res.json({}), { private: true });
  app.router.post('/raw', async (req, res) => res.json({ n: (await app.readBody(req, req.bodyLimit)).length }));
  app.router.get('/slow', (req, res) => setTimeout(() => res.json({ ok: 1 }), 150));
  app.onShutdown(() => { hookCalls.push('first'); });
  app.onShutdown(() => { hookCalls.push('second'); });
  app.onShutdown(() => { throw new Error('hook failed'); });
  port = (await app.listen(0, '127.0.0.1')).port;
});

after(async () => {
  await app.close({ grace: 100 });
  rmSync(root, { recursive: true, force: true });
});

const call = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin', ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: text.startsWith('{') ? JSON.parse(text) : null }));
  });
  req.on('error', reject);
  req.end(body);
});

test('/health and security headers', async () => {
  const r = await call('/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'ok');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  const csp = r.headers['content-security-policy'];
  for (const d of ["object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'"]) assert.ok(csp.includes(d), d);
  assert.ok(!/script-src|default-src/.test(csp), 'the baseline does not restrict scripts or styles');
});

test('path and query parameters, 404, 405 with Allow, HEAD', async () => {
  const r = await call('/users/42?a=1&a=2&b=x');
  assert.deepEqual(r.json, { id: '42', q: { a: ['1', '2'], b: 'x' } });
  const nf = await call('/nope', { headers: { Accept: 'application/json' } });
  assert.equal(nf.status, 404);
  assert.equal(nf.json.error.code, 'not_found');
  const na = await call('/echo');
  assert.equal(na.status, 405);
  assert.equal(na.headers.allow, 'POST');
  assert.equal((await call('/health', { method: 'HEAD' })).text, '');
  assert.equal((await call('/users/%E0%A4%A')).status, 400);
});

test('OPTIONS: for a path and for *', async () => {
  const r = await call('/echo', { method: 'OPTIONS' });
  assert.equal(r.status, 204);
  assert.match(r.headers.allow, /POST/);
  assert.equal((await call('*', { method: 'OPTIONS' })).status, 204);
  assert.equal((await call('/nope', { method: 'OPTIONS' })).status, 404);
});

test('static files are served when there is no route', async () => {
  const r = await call('/hello.txt');
  assert.equal(r.status, 200);
  assert.equal(r.text, 'hi');
});

test('private route without a user loader: 401', async () => {
  assert.equal((await call('/secret')).status, 401);
});

test('body: JSON, route limit, custom parsing via readBody', async () => {
  const J = { 'Content-Type': 'application/json' };
  assert.deepEqual((await call('/echo', { method: 'POST', body: '{"a":1}', headers: J })).json, { a: 1 });
  assert.equal((await call('/echo', { method: 'POST', body: JSON.stringify({ a: 'x'.repeat(60) }), headers: J })).status, 413);
  const raw = await call('/raw', { method: 'POST', body: 'a'.repeat(30), headers: { 'Content-Type': 'multipart/form-data; boundary=x' } });
  assert.equal(raw.json.n, 30);
});

test('exception in a handler: 500 without details', async () => {
  const r = await call('/boom');
  assert.equal(r.status, 500);
  assert.doesNotMatch(r.text, /secret/);
});

test('bad request line: 400 from the server, not a crash', async () => {
  const net = await import('node:net');
  const text = await new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('GARBAGE\r\n\r\n'));
    let t = '';
    s.on('data', (c) => { t += c; });
    s.on('close', () => resolve(t));
  });
  assert.match(text, /^HTTP\/1\.1 400/);
  assert.equal((await call('/health')).status, 200);
});

test('shutdown: the active request finishes, then hooks in reverse order, a hook error does not interfere', async () => {
  const slow = call('/slow');
  await new Promise((r) => setTimeout(r, 30));
  const closing = app.close({ grace: 2000 });
  assert.equal((await slow).status, 200);
  await closing;
  assert.deepEqual(hookCalls, ['second', 'first']);
  await app.close(); // a repeated call is safe
});

// Separate apps for shutdown checks
async function makeApp(setup) {
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1' } });
  const lines = [];
  const log = { debug: (m) => lines.push(['debug', m]), info: (m) => lines.push(['info', m]), warn() {}, error: (m) => lines.push(['error', m]), close: async () => {} };
  const a = createApp({ config, log });
  setup?.(a);
  const p = (await a.listen(0, '127.0.0.1')).port;
  return { a, p, lines };
}

test('shutdown: a keep-alive connection does not delay completion', async () => {
  const { a, p } = await makeApp();
  const agent = new http.Agent({ keepAlive: true });
  await new Promise((resolve) => http.get({ port: p, host: '127.0.0.1', path: '/health', agent }, (r) => { r.resume(); r.on('end', resolve); }));
  const t = Date.now();
  await a.close({ grace: 5000 });
  assert.ok(Date.now() - t < 1500, `shutdown took ${Date.now() - t} ms`);
  agent.destroy();
});

test('shutdown: a hook closes the upgraded socket before waiting for the server to close', async () => {
  const net = await import('node:net');
  let upgraded;
  const { a, p } = await makeApp((app) => {
    app.server.on('upgrade', (req, socket) => { upgraded = socket; socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'); });
    app.onShutdown(() => { upgraded.destroy(); });
  });
  await new Promise((resolve) => {
    const s = net.connect(p, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'));
    s.once('data', resolve);
    s.on('error', () => {});
  });
  const t = Date.now();
  await a.close({ grace: 500 });
  assert.ok(Date.now() - t < 3000);
});

test('shutdown: a repeated close waits for the first and returns the same result', async () => {
  const { a } = await makeApp((app) => app.onShutdown(() => new Promise((r) => setTimeout(r, 100))));
  const first = a.close();
  let secondDone = false;
  const second = a.close().then(() => { secondDone = true; });
  assert.equal(secondDone, false);
  await Promise.all([first, second]);
  assert.equal(a.close(), a.close());
});

test('access log: a client abort is logged as aborted, /health at debug level', async () => {
  const { a, p, lines } = await makeApp((app) => app.router.get('/hang', () => new Promise(() => {})));
  const req = http.request({ port: p, host: '127.0.0.1', path: '/hang' });
  req.on('error', () => {});
  req.end();
  await new Promise((r) => setTimeout(r, 50));
  req.destroy();
  await new Promise((r) => setTimeout(r, 50));
  await new Promise((resolve) => http.get({ port: p, host: '127.0.0.1', path: '/health' }, (r) => { r.resume(); r.on('end', resolve); }));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(lines.some(([lvl, m]) => lvl === 'info' && /GET \/hang aborted/.test(m)), JSON.stringify(lines));
  assert.ok(lines.some(([lvl, m]) => lvl === 'debug' && /GET \/health 200/.test(m)));
  await a.close({ grace: 100 });
});

test('a failure in sendError does not leave the request hanging, an exception after the response does not cut it off', async () => {
  const { a, p } = await makeApp((app) => {
    app.router.get('/badheader', () => { throw new HttpError(400, 'x', { headers: { 'X-A': 'a\nb' } }); });
    app.router.get('/after', (req, res) => { res.json({ ok: 1 }); throw new Error('after response'); });
  });
  const r = await new Promise((resolve) => http.get({ port: p, host: '127.0.0.1', path: '/after' }, (res) => {
    let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve(t));
  }));
  assert.equal(r, '{"ok":1}');
  // A malformed header breaks sendError itself: the client quickly gets a dropped connection, not a hang.
  const t = Date.now();
  const outcome = await new Promise((resolve) => {
    const req = http.get({ port: p, host: '127.0.0.1', path: '/badheader' }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', (e) => resolve(e.code));
  });
  assert.equal(outcome, 'ECONNRESET');
  assert.ok(Date.now() - t < 1000);
  await a.close({ grace: 100 });
});

test('431: oversized headers are answered by the built-in handler', async () => {
  const { a, p } = await makeApp();
  const status = await new Promise((resolve) => {
    const req = http.get({ port: p, host: '127.0.0.1', path: '/health', headers: { 'X-Big': 'a'.repeat(20000) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('error'));
  });
  assert.equal(status, 431);
  await a.close({ grace: 100 });
});
