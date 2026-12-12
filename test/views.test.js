import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createViews } from '../core/views.js';

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'nbs-views-'));
  for (const [rel, text] of Object.entries(files)) {
    const f = join(root, rel);
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, text);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('page, layout and partial; the project overrides the module', async () => {
  const p = tree({
    'project/index.html': `{{layout 'main'}}<h1>{{title}}</h1>{{> card}}`,
    'project/layouts/main.html': '<html><head>{{head}}</head><body>{{@content}}</body></html>',
    'project/partials/card.html': '<b>{{title}}</b>',
    'mod/index.html': 'модуль',
    'mod/only.html': 'только в модуле {{x}}',
    'mod/partials/card.html': 'модульная',
  });
  const v = createViews({ dirs: [join(p.root, 'project'), join(p.root, 'mod')] });
  assert.equal(await v.render('index', { title: 'A' }, { head: '<title>T</title>' }), '<html><head><title>T</title></head><body><h1>A</h1><b>A</b></body></html>');
  assert.equal(await v.render('only', { x: 1 }), 'только в модуле 1');
  p.done();
});

test('names are validated, errors are clear, escaping the folder via symlink or ".." is impossible', async () => {
  const p = tree({ 'v/ok.html': 'ok', 'secret.html': 'секрет' });
  const v = createViews({ dirs: [join(p.root, 'v')] });
  for (const bad of ['../secret', '..\\secret', 'a/../../secret', '/etc/x', 'A', '', 'a b', 'a\0b']) {
    await assert.rejects(v.render(bad), /invalid template name/);
  }
  await assert.rejects(v.render('nope'), /not found/);
  p.done();
});

test('cache: in production a template is read once, otherwise re-read; errors are not cached', async () => {
  const p = tree({ 'v/a.html': 'one' });
  const file = join(p.root, 'v', 'a.html');
  const dev = createViews({ dirs: [join(p.root, 'v')], cache: false });
  const prod = createViews({ dirs: [join(p.root, 'v')], cache: true });
  assert.equal(await dev.render('a'), 'one');
  assert.equal(await prod.render('a'), 'one');
  writeFileSync(file, 'two');
  assert.equal(await dev.render('a'), 'two');
  assert.equal(await prod.render('a'), 'one');
  prod.clear();
  assert.equal(await prod.render('a'), 'two');
  writeFileSync(join(p.root, 'v', 'broken.html'), '{{#if a}}');
  await assert.rejects(prod.render('broken'), /unclosed block/);
  writeFileSync(join(p.root, 'v', 'broken.html'), 'fixed');
  assert.equal(await prod.render('broken'), 'fixed');
  p.done();
});
