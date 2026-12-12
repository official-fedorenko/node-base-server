import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter, normalizeOptions } from '../core/router.js';

const h = () => {};

test('match: static, parameters, decoding', () => {
  const r = createRouter();
  r.get('/', h);
  r.get('/users/:id', h);
  r.get('/files/:name/info', h);
  assert.equal(r.match('GET', '/').found, true);
  const m = r.match('GET', '/users/a%20b');
  assert.equal(m.params.id, 'a b');
  assert.equal(r.match('GET', '/files/x%2Fy/info').params.name, 'x/y');
  assert.deepEqual(r.match('GET', '/nope'), { found: false, allow: [], routes: [] });
  assert.equal(r.match('GET', '/users/').found, false); // an empty parameter does not match
});

test('match: a static segment beats a parameter, registration order does not matter', () => {
  const r = createRouter();
  r.get('/users/:id', () => 'param');
  r.get('/users/me', () => 'static');
  assert.equal(r.match('GET', '/users/me').route.handler(), 'static');
  assert.equal(r.match('GET', '/users/7').route.handler(), 'param');
});

test('match: 405 with Allow, HEAD as GET, broken encoding', () => {
  const r = createRouter();
  r.get('/a', h);
  r.post('/a', h);
  assert.deepEqual(r.match('PUT', '/a').allow.sort(), ['GET', 'HEAD', 'POST']);
  assert.equal(r.match('HEAD', '/a').found, true);
  r.get('/b/:x', h);
  assert.equal(r.match('GET', '/b/%E0%A4%A').badRequest, true);
});

test('params: without a prototype', () => {
  const r = createRouter();
  r.get('/p/:__proto__/:constructor', h);
  const m = r.match('GET', '/p/1/2');
  assert.equal(Object.getPrototypeOf(m.params), null);
  assert.equal(Object.keys(m.params).length, 2);
  assert.equal(({}).polluted, undefined);
});

test('registration: duplicates, bad paths, repeated parameter', () => {
  const r = createRouter();
  r.get('/a/:x', h);
  assert.throws(() => r.get('/a/:y', h), /already registered/);
  r.post('/a/:x', h); // a different method is allowed
  for (const bad of ['a', '/a/', '/a//b', '/a?x', '/:', '/:1a', '/:x/:x']) {
    assert.throws(() => r.get(bad, h), Error, bad);
  }
  assert.throws(() => r.get('/ok', 'not a function'), /function/);
});

test('options: implied flags and incompatibilities', () => {
  const o = normalizeOptions('get', '/x', { roles: ['admin'] });
  assert.equal(o.private, true);
  assert.equal(o.noindex, true);
  assert.equal(o.lang, true);
  assert.equal(normalizeOptions('get', '/x', { private: true }).noindex, true);
  assert.equal(normalizeOptions('get', '/x', {}).noindex, false);
  for (const bad of [{ public: true, private: true }, { public: true, noindex: true }, { public: true, lang: false }, { public: true, roles: ['a'] }]) {
    assert.throws(() => normalizeOptions('get', '/x', bad), /public/);
  }
  assert.throws(() => normalizeOptions('get', '/x', { foo: 1 }), /unknown/);
  assert.throws(() => normalizeOptions('get', '/x', { bodyLimit: 0 }), /bodyLimit/);
  assert.throws(() => normalizeOptions('get', '/x', { roles: [] }), /roles/);
  assert.throws(() => normalizeOptions('get', '/x', { langs: [] }), /langs/);
  assert.throws(() => normalizeOptions('get', '/x', { loginLimit: true }), /POST/);
  assert.equal(normalizeOptions('post', '/x', { loginLimit: true }).loginLimit, true);
  assert.throws(() => { o.private = false; }, TypeError);
});

test('scoped: routes appear only after commit, on conflict everything is rolled back', () => {
  const r = createRouter();
  r.get('/core', h);
  const s = r.scoped();
  s.router.get('/m1', h).get('/m2', h);
  assert.equal(r.match('GET', '/m1').found, false);
  s.commit();
  assert.equal(r.match('GET', '/m2').found, true);

  const bad = r.scoped();
  bad.router.get('/m3', h);
  bad.router.get('/core', h); // conflict with the core
  assert.throws(() => bad.commit(), /already registered/);
  assert.equal(r.match('GET', '/m3').found, false);
  assert.equal(r.match('GET', '/core').found, true);
  assert.equal(r.routes().length, 3);
});

test('405: routes contains the path routes, HEAD without GET gives 405', () => {
  const r = createRouter();
  r.post('/login', h, { lang: false });
  const m = r.match('GET', '/login');
  assert.deepEqual(m.allow, ['POST']);
  assert.equal(m.routes[0].options.lang, false);
  assert.deepEqual(r.match('HEAD', '/login').allow, ['POST']);
});

test('overlapping patterns: different methods, the more static one on the left wins', () => {
  const r = createRouter();
  r.get('/a/:x/c', () => 'x-c');
  r.get('/a/b/:y', () => 'b-y');
  r.post('/a/b/c', h);
  assert.equal(r.match('GET', '/a/b/c').route.handler(), 'b-y');
  assert.deepEqual(r.match('PUT', '/a/b/c').allow.sort(), ['GET', 'HEAD', 'POST']);
});

test('options: undefined does not override defaults, public only GET without parameters, langs and lang:false', () => {
  const o = normalizeOptions('get', '/x', { lang: undefined, public: undefined, loginLimit: undefined });
  assert.deepEqual([o.lang, o.public, o.loginLimit], [true, false, false]);
  assert.throws(() => normalizeOptions('post', '/x', { public: true }), /only for GET/);
  assert.throws(() => normalizeOptions('get', '/u/:id', { public: true }), /without path parameters/);
  assert.throws(() => normalizeOptions('get', '/x', { langs: ['en'], lang: false }), /langs/);
});

test('scoped: an options error is thrown immediately, commit throws the same error again', () => {
  const r = createRouter();
  const s = r.scoped();
  assert.throws(() => s.router.get('/x', h, { bad: 1 }), /unknown/);
  r.get('/dup', h);
  const t = r.scoped();
  t.router.get('/dup', h);
  assert.throws(() => t.commit(), /already registered/);
  assert.throws(() => t.commit(), /already registered/);
});

test('scoped: the router has no commit, after commit and abandon routes are not accepted', () => {
  const r = createRouter();
  const s = r.scoped();
  assert.equal(s.router.commit, undefined);
  s.router.get('/a1', h);
  s.commit();
  assert.throws(() => s.router.get('/late', h), /only inside the module register/);
  assert.equal(r.match('GET', '/late').found, false);
  const dead = r.scoped();
  dead.router.get('/dead', h);
  dead.abandon();
  assert.throws(() => dead.router.get('/x', h), /only inside the module register/);
  assert.equal(r.match('GET', '/dead').found, false);
});
