import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadI18n, I18nError } from '../core/i18n.js';

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'nbs-i18n-'));
  for (const [rel, data] of Object.entries(files)) {
    const f = join(root, rel);
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

const logger = () => { const w = []; return { warn: (m) => w.push(m), w }; };

test('translation, parameters, fallback to the default language and to the key with a warning (once)', async () => {
  const p = tree({ 'i18n/lt.json': { 'menu.home': 'Pradžia', hello: 'Labas, {name}! {n}', only_lt: 'tik' }, 'i18n/en.json': { 'menu.home': 'Home' } });
  const log = logger();
  const i = await loadI18n({ langs: ['lt', 'en', 'ru'], defaultLang: 'lt', dir: join(p.root, 'i18n'), log });
  assert.equal(i.t('en', 'menu.home'), 'Home');
  assert.equal(i.t('lt', 'hello', { name: 'Ян', n: 3 }), 'Labas, Ян! 3');
  assert.equal(i.t('lt', 'hello', { name: {} }), 'Labas, {name}! {n}'); // not a primitive: not substituted
  assert.equal(i.t('en', 'only_lt'), 'tik');
  assert.equal(i.t('en', 'only_lt'), 'tik');
  assert.equal(i.t('ru', 'menu.home'), 'Pradžia'); // no ru dictionary: fallback
  assert.equal(i.t('en', 'nope.key'), 'nope.key');
  assert.equal(i.t('en', 'nope.key'), 'nope.key');
  assert.equal(log.w.filter((m) => m.includes('nope.key')).length, 1);
  assert.equal(log.w.filter((m) => m.includes('only_lt')).length, 1);
  assert.equal(i.t('zz', 'menu.home'), 'Pradžia'); // unknown language
  p.done();
});

test('parameters are own only, the prototype is not read', async () => {
  const p = tree({ 'i18n/lt.json': { a: '{constructor}{toString}{x}' } });
  const i = await loadI18n({ langs: ['lt'], defaultLang: 'lt', dir: join(p.root, 'i18n') });
  assert.equal(i.t('lt', 'a', { x: 1 }), '{constructor}{toString}1');
  p.done();
});

test('module dictionaries: keys with the name prefix; conflicts and foreign keys are rejected', async () => {
  const p = tree({
    'i18n/lt.json': { 'menu.home': 'A' },
    'modules/files/i18n/lt.json': { 'files.upload': 'Įkelti' },
    'modules/bad/i18n/lt.json': { 'menu.x': 'x' },
  });
  const dir = join(p.root, 'i18n');
  const i = await loadI18n({ langs: ['lt'], defaultLang: 'lt', dir, modules: [{ name: 'files', dir: join(p.root, 'modules/files') }] });
  assert.equal(i.t('lt', 'files.upload'), 'Įkelti');
  await assert.rejects(loadI18n({ langs: ['lt'], defaultLang: 'lt', dir, modules: [{ name: 'bad', dir: join(p.root, 'modules/bad') }] }), /must start with "bad\."/);
  p.done();
  const q = tree({ 'i18n/lt.json': { 'files.x': 'a' }, 'modules/files/i18n/lt.json': { 'files.x': 'b' } });
  await assert.rejects(loadI18n({ langs: ['lt'], defaultLang: 'lt', dir: join(q.root, 'i18n'), modules: [{ name: 'files', dir: join(q.root, 'modules/files') }] }), /already defined/);
  q.done();
});

test('bad dictionaries: not JSON, not an object, nesting, bad keys, bad language code', async () => {
  const cases = [['{oops', /invalid JSON/], ['[]', /expected a/], [{ a: { b: 'x' } }, /must be a string/], [{ 'a b': 'x' }, /invalid key/], [{ __proto__x: 'ok', 'a..b': 'x' }, /invalid key/]];
  for (const [data, re] of cases) {
    const p = tree({ 'i18n/lt.json': data });
    await assert.rejects(loadI18n({ langs: ['lt'], defaultLang: 'lt', dir: join(p.root, 'i18n') }), (e) => e instanceof I18nError && re.test(e.message));
    p.done();
  }
  const p = tree({});
  await assert.rejects(loadI18n({ langs: ['../x'], defaultLang: 'lt', dir: p.root }), /invalid language code/);
  const i = await loadI18n({ langs: ['lt'], defaultLang: 'lt', dir: join(p.root, 'missing') }); // no folder: empty dictionary
  assert.equal(i.t('lt', 'k'), 'k');
  p.done();
});

test('the __proto__ key from a dictionary does not pollute the prototype', async () => {
  const p = tree({ 'i18n/lt.json': '{"__proto__":"x","a":"b"}' });
  const i = await loadI18n({ langs: ['lt'], defaultLang: 'lt', dir: join(p.root, 'i18n') });
  assert.equal(i.t('lt', '__proto__'), 'x');
  assert.equal(({}).x, undefined);
  assert.equal(i.t('lt', 'toString'), 'toString'); // not from the prototype
  p.done();
});

test('BOM in a dictionary, keys not from a dictionary, warning limit, a bad module dictionary is skipped', async () => {
  const p = tree({
    'i18n/lt.json': '\uFEFF{"a":"A","n":"{n}"}',
    'modules/bad/i18n/lt.json': { 'x.k': 'v' },
    'modules/good/i18n/lt.json': { 'good.k': 'ok' },
  });
  const log = { w: [], e: [], warn(m) { this.w.push(m); }, error(m) { this.e.push(m); } };
  const modules = [{ name: 'bad', dir: join(p.root, 'modules/bad') }, { name: 'good', dir: join(p.root, 'modules/good') }];
  const i = await loadI18n({ langs: ['lt'], defaultLang: 'lt', dir: join(p.root, 'i18n'), modules, log });
  assert.equal(i.t('lt', 'a'), 'A');
  assert.equal(i.t('lt', 'good.k'), 'ok');
  assert.equal(log.e.length, 1);
  assert.match(log.e[0], /bad/);
  assert.equal(i.t('lt', undefined), 'undefined');
  assert.equal(i.t('lt', '<script>alert(1)</script>'), '<script>alert(1)</script>');
  assert.equal(log.w.length, 1); // only "undefined" as key-like
  for (let n = 0; n < 2000; n++) i.t('lt', `missing.k${n}`);
  assert.ok(log.w.length <= 503);
  assert.equal(i.t('lt', 'n', Object.assign(Object.create(null), { n: 5n })), '5');
  p.done();
});
