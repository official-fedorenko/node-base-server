import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStatic, safeSegments, segmentsAllowed } from '../core/static.js';

let base, server, port, symlinkOk = false, junctionOk = false, shortEnv = null;

before(async () => {
  base = mkdtempSync(join(tmpdir(), 'nbs-static-'));
  const pub = join(base, 'public');
  mkdirSync(join(pub, 'css'), { recursive: true });
  writeFileSync(join(pub, 'css', 'a.css'), 'body{}');
  writeFileSync(join(pub, 'a.unknownext'), 'x');
  writeFileSync(join(pub, '.env'), 'SECRET=1');
  writeFileSync(join(base, 'secret.txt'), 'outside');
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(base, 'outside', 'secret.txt'), 'outside');
  try { symlinkSync(join(base, 'secret.txt'), join(pub, 'link.txt')); symlinkOk = true; } catch { /* на Windows без прав симлинки недоступны */ }
  try { symlinkSync(join(base, 'outside'), join(pub, 'jn'), 'junction'); junctionOk = true; } catch { /* пропускаем */ }
  if (process.platform === 'win32') {
    // Короткое имя 8.3 файла .env (если на диске включена их генерация).
    try {
      const out = execFileSync('cmd', ['/c', 'dir', '/x', '/a:-d', pub], { encoding: 'utf8' });
      shortEnv = out.split(/\r?\n/).map((l) => l.match(/\s(\S+~\d)\s+\.env\s*$/)).find(Boolean)?.[1] ?? null;
    } catch { /* нет cmd: пропускаем */ }
  }
  const serve = createStatic(pub);
  server = http.createServer(async (req, res) => {
    const pathname = req.url.split('?')[0];
    if (!(await serve(req, res, pathname))) { res.writeHead(404); res.end('nf'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => {
  server.close();
  rmSync(base, { recursive: true, force: true });
});

const get = (path, { method = 'GET', headers } = {}) => new Promise((resolve, reject) => {
  http.request({ port, host: '127.0.0.1', path, method, headers }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', reject).end();
});

test('отдаёт файл с правильным типом и заголовками', async () => {
  const r = await get('/css/a.css');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'body{}');
  assert.equal(r.headers['content-type'], 'text/css; charset=utf-8');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal((await get('/a.unknownext')).headers['content-type'], 'application/octet-stream');
});

test('HEAD без тела, ETag и 304', async () => {
  const h = await get('/css/a.css', { method: 'HEAD' });
  assert.equal(h.status, 200);
  assert.equal(h.body, '');
  const r = await get('/css/a.css', { headers: { 'If-None-Match': h.headers.etag } });
  assert.equal(r.status, 304);
});

test('не-GET и несуществующее: не обрабатывается', async () => {
  assert.equal((await get('/css/a.css', { method: 'POST' })).status, 404);
  assert.equal((await get('/css/nope.css')).status, 404);
  assert.equal((await get('/css')).status, 404); // каталог
  assert.equal((await get('/')).status, 404);
});

test('защита от выхода за пределы и опасных имён', async () => {
  const bad = [
    '/../secret.txt', '/css/../../secret.txt', '/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt',
    '/..%5csecret.txt', '/css%5c..%5c..%5csecret.txt', '/a%00.css', '/.env', '/css/.%2e/x',
    '/CON', '/css/nul.css', '/com1.txt', '/lpt9', '/a.css.', '/a.css%20', '/c:/x', '/a.css::$DATA', '/%E0%A4%A',
    '/css//a.css',
  ];
  for (const p of bad) assert.equal((await get(p)).status, 404, p);
});

test('символьная ссылка наружу не отдаётся', async (t) => {
  if (!symlinkOk) return t.skip('нет прав на symlink');
  assert.equal((await get('/link.txt')).status, 404);
});

test('junction наружу не отдаётся', async (t) => {
  if (!junctionOk) return t.skip('junction недоступен');
  assert.equal((await get('/jn/secret.txt')).status, 404);
});

test('короткое имя 8.3 не обходит запрет на скрытые файлы', async (t) => {
  if (!shortEnv) return t.skip('короткие имена на этом диске выключены');
  assert.equal((await get('/' + shortEnv)).status, 404);
});

test('segmentsAllowed: проверка реального пути', () => {
  assert.equal(segmentsAllowed(['css', 'a.css']), true);
  assert.equal(segmentsAllowed(['.env']), false);
  assert.equal(segmentsAllowed(['x', 'CON .txt']), false);
  assert.equal(segmentsAllowed(['CONIN$']), false);
});

test('регистр, чужой ETag, HEAD на отсутствующем, обрыв клиента', async () => {
  if (process.platform === 'win32') assert.equal((await get('/CSS/A.CSS')).status, 200);
  assert.equal((await get('/css/a.css', { headers: { 'If-None-Match': 'W/"zzz"' } })).status, 200);
  assert.equal((await get('/nope', { method: 'HEAD' })).status, 404);
  await new Promise((resolve) => {
    const req = http.request({ port, host: '127.0.0.1', path: '/css/a.css' });
    req.on('error', resolve);
    req.end();
    req.destroy();
    setTimeout(resolve, 50);
  });
  assert.equal((await get('/css/a.css')).status, 200); // сервер жив
});

test('safeSegments: единичные случаи', () => {
  assert.deepEqual(safeSegments('/a/b.css'), ['a', 'b.css']);
  assert.equal(safeSegments('/a/../b'), null);
  assert.equal(safeSegments('a'), null);
  assert.equal(safeSegments('/ü/файл.css')?.length, 2);
  assert.equal(safeSegments('/%C3%BC.css')[0], 'ü.css');
});
