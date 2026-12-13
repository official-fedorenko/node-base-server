import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFlash, collectToasts } from '../core/flash.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';

test('seal and open: a round trip; any change, a foreign secret or a malformed value gives null', () => {
  const f = createFlash('secret-1');
  const sealed = f.seal({ type: 'ok', key: 'admin.msg.ok', params: { n: 3, name: 'x', bad: { a: 1 }, 'bad key': 'y' } });
  assert.deepEqual(f.open(sealed), { type: 'ok', key: 'admin.msg.ok', params: { n: '3', name: 'x' } });
  const [body, mac] = sealed.split('.');
  assert.equal(f.open(`${Buffer.from(JSON.stringify({ t: 'error', k: 'admin.msg.ok', p: {} })).toString('base64url')}.${mac}`), null, 'another body, the same mac');
  assert.equal(f.open(`${body}.${mac.slice(0, -1)}A`), null);
  assert.equal(createFlash('secret-2').open(sealed), null);
  for (const bad of ['', 'x', '.', 'a.b', undefined, null, 5, `${body}.`, 'x'.repeat(2000)]) assert.equal(f.open(bad), null, String(bad).slice(0, 20));
  assert.throws(() => f.seal({ type: 'warn', key: 'k' }), /type/);
  assert.throws(() => f.seal({ type: 'ok', key: '<script>' }), /key/);
});

test('collectToasts: the cookie, data.toasts and the older message pattern; limits and types', () => {
  assert.deepEqual(collectToasts({ flashed: null, data: {} }), []);
  assert.deepEqual(collectToasts({ flashed: { type: 'ok', text: 'A' }, data: { toasts: [{ type: 'error', text: 'B' }], message: 'C', messageBad: true } }), [
    { type: 'ok', text: 'A' }, { type: 'error', text: 'B' }, { type: 'error', text: 'C' },
  ]);
  assert.equal(collectToasts({ data: { message: 'M', messageOk: true } })[0].type, 'ok');
  assert.equal(collectToasts({ data: { message: 'M' } })[0].type, 'info');
  assert.deepEqual(collectToasts({ data: { toasts: [{ type: 'evil', text: 'x' }, { type: 'ok', text: '' }, null, 'str'] } }), []);
  assert.equal(collectToasts({ data: { toasts: Array.from({ length: 20 }, () => ({ type: 'ok', text: 'x' })) } }).length, 5);
  assert.equal(collectToasts({ data: { message: 'y'.repeat(1000) } })[0].text.length, 300);
});

let root; let app; let port;
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-flash-'));
  mkdirSync(join(root, 'views'), { recursive: true });
  writeFileSync(join(root, 'views', 'page.html'), '{{#each toasts}}[{{type}}:{{text}}]{{/each}}|{{message}}');
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1', SESSION_SECRET: 'test-secret' } });
  app = createApp({ config, log: createLogger({ console: false }) });
  app.router.get('/set', (req, res) => { res.flash('ok', 'x.done', { n: 3 }); res.redirect('/show', 303); }, { lang: false });
  app.router.get('/show', (req, res) => app.render(req, res, 'page', { message: 'Old pattern', messageOk: true, toasts: [{ type: 'info', text: 'Direct' }] }), { lang: false });
  port = (await app.listen(0, '127.0.0.1')).port;
});
after(async () => {
  await app.close({ grace: 100 });
  rmSync(root, { recursive: true, force: true });
});
const get = (path, cookie) => new Promise((resolve, reject) => {
  http.get({ port, host: '127.0.0.1', path, headers: cookie ? { Cookie: cookie } : {} }, (res) => {
    let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  }).on('error', reject);
});

test('res.flash survives the redirect once; the message pattern becomes a toast and is not shown in the flow', async () => {
  const set = await get('/set');
  assert.equal(set.status, 303);
  const cookie = set.headers['set-cookie'][0];
  assert.match(cookie, /^flash=[\w-]+\.[\w-]+; Path=\/; Max-Age=60; HttpOnly; SameSite=Lax/);
  const shown = await get('/show', cookie.split(';')[0]);
  assert.equal(shown.text, '[ok:x.done][info:Direct][ok:Old pattern]|', 'the dictionary key stands in without a dictionary; message is cleared');
  assert.match(String(shown.headers['set-cookie']), /^flash=; Path=\/; Max-Age=0/, 'the cookie is cleared');
  const again = await get('/show');
  assert.equal(again.text, '[info:Direct][ok:Old pattern]|');
});

test('a forged or foreign flash cookie shows nothing but is cleared', async () => {
  const forged = `flash=${Buffer.from(JSON.stringify({ t: 'ok', k: 'x.done', p: {} })).toString('base64url')}.AAAA`;
  const r = await get('/show', forged);
  assert.equal(r.text, '[info:Direct][ok:Old pattern]|');
  assert.match(String(r.headers['set-cookie']), /Max-Age=0/);
});
