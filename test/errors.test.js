import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError, sendError, wantsJson } from '../core/errors.js';

function fakeRes() {
  return {
    headersSent: false, destroyed: false, status: null, headers: null, body: undefined,
    writeHead(s, h) { this.status = s; this.headers = h; this.headersSent = true; },
    end(b) { this.body = b; },
    destroy() { this.destroyed = true; },
  };
}
const req = (url = '/x', accept, method = 'GET') => ({ url, method, headers: accept ? { accept } : {} });

test('wantsJson: /api/ and Accept', () => {
  assert.equal(wantsJson(req('/api/x')), true);
  assert.equal(wantsJson(req('/x', 'application/json')), true);
  assert.equal(wantsJson(req('/x', 'text/html,application/json')), false);
  assert.equal(wantsJson(req('/x', 'application/json, text/html')), true);
  assert.equal(wantsJson(req('/x')), false);
});

test('sendError: JSON for the API, noindex always', () => {
  const res = fakeRes();
  sendError(req('/api/u'), res, new HttpError(404));
  assert.equal(res.status, 404);
  assert.equal(res.headers['X-Robots-Tag'], 'noindex');
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.deepEqual(JSON.parse(res.body), { error: { status: 404, code: 'not_found', message: 'Not Found' } });
  assert.equal(res.headers['Content-Length'], Buffer.byteLength(res.body));
});

test('sendError: HTML escapes the text, 5xx and foreign exceptions are not revealed', () => {
  const res = fakeRes();
  sendError(req(), res, new HttpError(400, '<script>x</script>'));
  assert.match(res.body, /&lt;script&gt;/);
  assert.doesNotMatch(res.body, /<script>/);

  const res2 = fakeRes();
  sendError(req(), res2, new Error('database password: 123'));
  assert.equal(res2.status, 500);
  assert.doesNotMatch(res2.body, /password/);

  const res3 = fakeRes();
  sendError(req('/api/x'), res3, new HttpError(503, 'internal'));
  assert.doesNotMatch(res3.body, /internal/);
});

test('sendError: headers from the error (Allow), HEAD without a body, already-sent headers', () => {
  const res = fakeRes();
  sendError(req('/x', undefined, 'HEAD'), res, new HttpError(405, undefined, { headers: { Allow: 'GET, HEAD' } }));
  assert.equal(res.headers.Allow, 'GET, HEAD');
  assert.equal(res.body, undefined);

  const sent = fakeRes();
  sent.headersSent = true;
  sendError(req(), sent, new HttpError(500));
  assert.equal(sent.destroyed, true);
  assert.equal(sent.status, null);
});

test('sendError: 413 closes the connection', () => {
  const res = fakeRes();
  sendError(req(), res, new HttpError(413));
  assert.equal(res.headers.Connection, 'close');
});

test('sendError: an unread request body closes the connection, a read one or no body keeps it', () => {
  const send = (headers, readableEnded) => { const res = fakeRes(); sendError({ method: 'POST', url: '/x', headers, readableEnded }, res, new HttpError(401)); return res.headers.Connection; };
  assert.equal(send({ 'content-length': '5' }, false), 'close');
  assert.equal(send({ 'transfer-encoding': 'chunked' }, false), 'close');
  assert.equal(send({ 'content-length': '5' }, true), undefined, 'the body was read');
  assert.equal(send({ 'content-length': '0' }, false), undefined);
  assert.equal(send({}, false), undefined);
});

test('HttpError: a status outside 400..599 is forbidden', () => {
  assert.throws(() => new HttpError(99), RangeError);
  assert.throws(() => new HttpError(200), RangeError);
  assert.throws(() => new HttpError(600), RangeError);
  assert.equal(new HttpError(599).status, 599);
});

test('sendError: 5xx with a custom text shows the standard status text; 408; pathname', () => {
  const res = fakeRes();
  sendError(req(), res, new HttpError(503, 'secret'));
  assert.doesNotMatch(res.body, /secret/);
  assert.match(res.body, /Service Unavailable/);
  const r2 = fakeRes();
  sendError(req(), r2, new HttpError(408));
  assert.equal(r2.headers.Connection, 'close');
  const r3 = fakeRes();
  sendError({ url: '/x', method: 'GET', headers: {} }, r3, new HttpError(404), { pathname: '/api/z' });
  assert.equal(r3.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(wantsJson(req('/x?y'), '/api'), true);
});
