import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { parseBody, readBody, parseForm } from '../core/body.js';
import { sendError, HttpError } from '../core/errors.js';

let server, port;

before(async () => {
  server = http.createServer(async (req, res) => {
    const limit = Number(req.headers['x-limit'] ?? 100);
    try {
      const body = req.url === '/raw' ? (await readBody(req, limit)).toString() : await parseBody(req, limit);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ body, proto: Object.getPrototypeOf(body) === null }));
    } catch (err) {
      sendError(req, res, err, { pathname: '/api/x' });
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => server.close());

function post(path, body, headers = {}, { chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', path, method: 'POST', headers: chunked ? { ...headers } : { 'Content-Length': Buffer.byteLength(body), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, json: text.startsWith('{') ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (chunked) { for (const part of body) req.write(part); req.end(); } else req.end(body);
  });
}

const J = { 'Content-Type': 'application/json' };
const F = { 'Content-Type': 'application/x-www-form-urlencoded' };

test('JSON and form are parsed, an empty body gives {}', async () => {
  assert.deepEqual((await post('/', '{"a":1}', J)).json.body, { a: 1 });
  const f = await post('/', 'a=1&b=%D1%84&a=2', F);
  assert.deepEqual(f.json.body, { a: ['1', '2'], b: 'ф' });
  assert.equal(f.json.proto, true);
  assert.deepEqual((await post('/', '', J)).json.body, {});
  assert.deepEqual((await post('/', '', {})).json.body, {});
});

test('form: __proto__ as a normal key without pollution', () => {
  const o = parseForm('__proto__=x&constructor=y');
  assert.equal(Object.getPrototypeOf(o), null);
  assert.equal(o.constructor, 'y');
  assert.equal(({}).x, undefined);
});

test('errors: bad JSON 400, non-UTF-8 400, foreign type 415, body without a type 415', async () => {
  assert.equal((await post('/', '{oops', J)).status, 400);
  assert.equal((await post('/', Buffer.from([0xff, 0xfe, 0x41]), J)).status, 400);
  assert.equal((await post('/', 'x', { 'Content-Type': 'multipart/form-data; boundary=x' })).status, 415);
  assert.equal((await post('/', 'x', {})).status, 415);
});

test('limit: exactly the limit passes, limit+1 by Content-Length gives 413 without reading', async () => {
  const ok = 'a'.repeat(100);
  assert.equal((await post('/raw', ok, { 'X-Limit': '100', ...J })).status, 200);
  const r = await post('/raw', ok + 'a', { 'X-Limit': '100', ...J });
  assert.equal(r.status, 413);
  assert.equal(r.json.error.code, 'payload_too_large');
});

test('limit: chunked is cut off at the limit', async () => {
  const parts = ['a'.repeat(60), 'a'.repeat(60)];
  const r = await post('/raw', parts, { 'X-Limit': '100', 'Transfer-Encoding': 'chunked', ...J }, { chunked: true });
  assert.equal(r.status, 413);
  const ok = await post('/raw', ['a'.repeat(50), 'a'.repeat(50)], { 'X-Limit': '100', 'Transfer-Encoding': 'chunked', ...J }, { chunked: true });
  assert.equal(ok.status, 200);
});

test('bad Content-Length: 400 (checked via the function, an http client will not send this)', async () => {
  const fake = { headers: { 'content-length': '-5' } };
  await assert.rejects(readBody(fake, 10), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(readBody({ headers: { 'content-length': '11' } }, 10), (e) => e.status === 413);
});

test('aborted request: 400 without hanging', async () => {
  const req = http.request({ port, host: '127.0.0.1', path: '/raw', method: 'POST', headers: { 'Content-Length': 50, ...J } });
  req.on('error', () => {});
  req.write('abc');
  await new Promise((r) => setTimeout(r, 30));
  req.destroy();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await post('/', '{}', J)).status, 200); // the server is alive
});

test('form: 25,000 repeats of a key are parsed quickly (no O(n²))', () => {
  const t = performance.now();
  const o = parseForm('a=1&'.repeat(25000));
  assert.equal(o.a.length, 25000);
  assert.ok(performance.now() - t < 500, `took ${performance.now() - t} ms`);
});

test('JSON: __proto__ is dropped, the top level is an object only', async () => {
  const r = await post('/', '{"a":1,"__proto__":{"x":1},"n":{"__proto__":{"y":1}}}', J);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.body, { a: 1, n: {} });
  for (const bad of ['null', '[1]', '5', '"s"', 'true']) assert.equal((await post('/', bad, J)).status, 400, bad);
});

test('Content-Encoding and charset: 415', async () => {
  assert.equal((await post('/', '{}', { ...J, 'Content-Encoding': 'gzip' })).status, 415);
  assert.equal((await post('/', '{}', { ...J, 'Content-Encoding': 'identity' })).status, 200);
  assert.equal((await post('/', '{}', { 'Content-Type': 'application/json; charset=windows-1251' })).status, 415);
  assert.equal((await post('/', '{}', { 'Content-Type': 'application/json; charset=UTF-8' })).status, 200);
});

test('readBody called again on an already-read request does not hang', async () => {
  const srv = http.createServer(async (req, res) => {
    const first = await readBody(req);
    const second = await readBody(req);
    res.end(`${first.length}:${second.length}`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const p = srv.address().port;
  const text = await new Promise((resolve) => {
    http.request({ port: p, host: '127.0.0.1', method: 'POST', headers: { 'Content-Length': 3 } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve(t));
    }).end('abc');
  });
  srv.close();
  assert.equal(text, '3:0');
});
