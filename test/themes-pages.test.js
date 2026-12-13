import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanThemes, createThemes } from '../core/themes.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

function root(files) {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-tpages-'));
  for (const [rel, text] of Object.entries(files)) {
    const f = join(dir, rel);
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, text);
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const meta = (name, extra = {}) => JSON.stringify({ name, title: name, version: '1.0.0', ...extra });
const tpl = (over = {}) => ({ title: { en: 'Page' }, view: 'pages/page', fields: [{ name: 'body', type: 'html', label: { en: 'Body' } }], ...over });
const pagesOf = (templates) => ({ pages: { templates } });

test('the pages section is read, frozen into a plain structure, and optional', () => {
  const p = root({
    'default/theme.json': meta('default', pagesOf({ home: tpl({ view: 'pages/home' }), 'text-page': tpl({ fields: undefined }) })),
    'plain/theme.json': meta('plain'),
  });
  const themes = scanThemes(p.dir);
  assert.equal(themes.get('plain').pages, null);
  const t = themes.get('default').pages.templates;
  assert.deepEqual(Object.keys(t), ['home', 'text-page']);
  assert.equal(t.home.view, 'pages/home');
  assert.deepEqual(t.home.fields[0], { name: 'body', type: 'html', label: { en: 'Body' } });
  assert.deepEqual(t['text-page'].fields, []);
  assert.ok(Object.isFrozen(t.home));
  p.done();
});

test('a broken pages section skips the theme with a reason', () => {
  const bad = {
    'x-array': { pages: [] },
    'x-notemplates': { pages: {} },
    'x-key': pagesOf({ 'Bad Key': tpl() }),
    'x-view': pagesOf({ a: tpl({ view: '../etc/passwd' }) }),
    'x-view2': pagesOf({ a: tpl({ view: 'con' }) }),
    'x-type': pagesOf({ a: tpl({ fields: [{ name: 'f', type: 'wysiwyg' }] }) }),
    'x-fname': pagesOf({ a: tpl({ fields: [{ name: 'Bad-Name', type: 'text' }] }) }),
    'x-dup': pagesOf({ a: tpl({ fields: [{ name: 'f', type: 'text' }, { name: 'f', type: 'text' }] }) }),
    'x-title': pagesOf({ a: tpl({ title: { en: '<b>x</b>' } }) }),
    'x-notitle': pagesOf({ a: tpl({ title: undefined }) }),
    'x-label': pagesOf({ a: tpl({ fields: [{ name: 'f', type: 'text', label: { en: 'x'.repeat(101) } }] }) }),
    'x-many': pagesOf({ a: tpl({ fields: Array.from({ length: 51 }, (_, i) => ({ name: `f${i}`, type: 'text' })) }) }),
    'x-tobj': pagesOf({ a: 'text' }),
  };
  const files = { 'default/theme.json': meta('default') };
  for (const [name, extra] of Object.entries(bad)) files[`${name}/theme.json`] = meta(name, extra);
  const p = root(files);
  const reasons = [];
  const themes = scanThemes(p.dir, { warn: (m) => reasons.push(m) });
  assert.deepEqual([...themes.keys()], ['default']);
  assert.equal(reasons.length, Object.keys(bad).length, reasons.join('\n'));
  p.done();
});

test('pageTemplates: the theme first, then the default theme for the keys it lacks', () => {
  const p = root({
    'default/theme.json': meta('default', pagesOf({ home: tpl({ view: 'pages/home' }), page: tpl() })),
    'own/theme.json': meta('own', pagesOf({ landing: tpl({ view: 'pages/landing' }), page: tpl({ view: 'pages/own-page' }) })),
    'plain/theme.json': meta('plain'),
  });
  const config = { dirs: { themes: p.dir } };
  const themes = createThemes({ config, db: null, log: null });
  const keys = (theme) => themes.pageTemplates(theme).map((t) => `${t.key}:${t.view}`);
  assert.deepEqual(keys(themes.get('own')), ['landing:pages/landing', 'page:pages/own-page', 'home:pages/home']);
  assert.deepEqual(keys(themes.get('plain')), ['home:pages/home', 'page:pages/page'], 'no section: everything is inherited');
  assert.deepEqual(keys(themes.get('default')), ['home:pages/home', 'page:pages/page']);
  assert.deepEqual(keys(null), ['home:pages/home', 'page:pages/page']);
  p.done();
});

test('the shipped themes: default declares home and page and both colour modes', () => {
  const themes = scanThemes(join(REPO, 'themes'));
  const def = themes.get('default').pages.templates;
  assert.deepEqual(Object.keys(def), ['home', 'page']);
  assert.deepEqual(def.home.fields.map((f) => `${f.name}:${f.type}`), ['hero_title:text', 'hero_text:textarea', 'button_text:text', 'button_url:url', 'f1_title:text', 'f1_text:textarea', 'f2_title:text', 'f2_text:textarea', 'f3_title:text', 'f3_text:textarea', 'cta_title:text', 'cta_text:textarea', 'cta_button:text', 'cta_url:url']);
  assert.deepEqual(def.page.fields.map((f) => `${f.name}:${f.type}`), ['body:html']);
  assert.deepEqual(themes.get('default').modes, ['light', 'dark']);
  assert.ok(readFileSync(join(REPO, 'themes', 'default', 'views', 'pages', 'home.html'), 'utf8').includes('fields.hero_title'));
});

test('a page template whose view file does not exist is reported in the log; the theme still loads', () => {
  const p = root({
    'a/theme.json': meta('a', pagesOf({ x: tpl({ view: 'pages/nowhere' }), ok: tpl({ view: 'pages/here' }) })),
    'a/views/pages/here.html': 'here',
  });
  try {
    const warnings = [];
    const themes = scanThemes(p.dir, { warn: (m) => warnings.push(m) });
    assert.ok(themes.has('a'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /page template "x" uses the view "pages\/nowhere"/);
  } finally { p.done(); }
});
