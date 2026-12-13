import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { createLogger } from '../core/log.js';
import { createApp } from '../core/app.js';
import { scanThemes } from '../core/themes.js';

// Colour modes: a theme declares "modes", the visitor's choice is the cookie "mode", POST /mode sets it.
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
let root; let app; let port;

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-modes-'));
  for (const d of ['views', 'public', 'i18n', 'packs', 'themes']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  const config = loadConfig({ root, file: 'x', env: { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en' } });
  app = createApp({ config, log: createLogger({ console: false }) });
  await app.initI18n();
  port = (await app.listen(0, '127.0.0.1')).port;
});
after(async () => {
  await app.close({ grace: 100 });
  rmSync(root, { recursive: true, force: true });
});
const call = (path, { method = 'GET', form, cookie } = {}) => new Promise((resolve, reject) => {
  const body = form ? new URLSearchParams(form).toString() : '';
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin', ...(cookie ? { Cookie: cookie } : {}), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
    let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('error', reject);
  req.end(body);
});

test('theme.json "modes": validated, the default theme offers both', () => {
  assert.deepEqual(scanThemes(join(REPO, 'themes')).get('default').modes, ['light', 'dark']);
  const dir = mkdtempSync(join(tmpdir(), 'nbs-modes-t-'));
  try {
    const make = (name, modes) => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, 'theme.json'), JSON.stringify({ name, title: name, version: '1.0.0', ...(modes === undefined ? {} : { modes }) })); };
    make('none'); make('one', ['dark']); make('bad1', ['sepia']); make('bad2', 'dark'); make('bad3', ['dark', 'dark']);
    const warnings = [];
    const themes = scanThemes(dir, { warn: (m) => warnings.push(m) });
    assert.deepEqual(themes.get('none').modes, []);
    assert.deepEqual(themes.get('one').modes, ['dark']);
    assert.deepEqual([...themes.keys()].sort(), ['none', 'one']);
    assert.equal(warnings.length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the page shows the switcher and data-mode follows the cookie; unknown values mean auto', async () => {
  const auto = await call('/');
  assert.match(auto.text, /<html lang="en" data-mode="auto">/);
  assert.match(auto.text, /<form method="post" action="\/mode" class="modes">/);
  assert.match(auto.text, /<button type="submit" name="mode" value="auto" aria-current="true">Auto<\/button>/);
  assert.match(String(auto.headers.vary), /Cookie/);
  const dark = await call('/', { cookie: 'mode=dark' });
  assert.match(dark.text, /data-mode="dark"/);
  assert.match(dark.text, /value="dark" aria-current="true"/);
  assert.match((await call('/', { cookie: 'mode=light' })).text, /data-mode="light"/);
  for (const bad of ['mode=neon', 'mode="><script>', 'mode=']) assert.match((await call('/', { cookie: bad })).text, /data-mode="auto"/, bad);
});

test('POST /mode sets the cookie for a year and goes back to a safe local path', async () => {
  const r = await call('/mode', { method: 'POST', form: { mode: 'dark', next: '/about?x=1' } });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/about?x=1');
  assert.match(String(r.headers['set-cookie']), /^mode=dark; Path=\/; Max-Age=31536000; SameSite=Lax/);
  assert.match(String((await call('/mode', { method: 'POST', form: { mode: 'auto', next: '/' } })).headers['set-cookie']), /^mode=auto;/);
  for (const next of ['//evil.example', 'https://evil.example', '\\evil', '/a\b', 'x', '']) {
    assert.equal((await call('/mode', { method: 'POST', form: { mode: 'light', next } })).headers.location, '/', JSON.stringify(next));
  }
  const bad = await call('/mode', { method: 'POST', form: { mode: 'sepia', next: '/' } });
  assert.equal(bad.status, 303);
  assert.equal(bad.headers['set-cookie'], undefined, 'an unknown mode sets nothing');
  assert.equal((await call('/mode')).status, 405, 'GET never changes state');
});
