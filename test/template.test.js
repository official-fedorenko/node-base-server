import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileTemplate, TemplateError, escapeHtml, jsonForScript, sanitizeUrl } from '../core/template.js';

const run = async (src, ctx = {}, env = {}, opts = {}) => (await compileTemplate(src, opts)).render(ctx, env);
const bad = (src, re, opts) => assert.rejects(compileTemplate(src, opts), (e) => e instanceof TemplateError && re.test(e.message));

test('вывод экранируется, raw нет, объекты и отсутствующие значения дают пустую строку', async () => {
  assert.equal(await run('<p>{{a}}</p>', { a: `<b>"x" & 'y'</b>` }), '<p>&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;</p>');
  assert.equal(await run('{{{a}}}', { a: '<b>' }), '<b>');
  assert.equal(await run('[{{a}}][{{b}}][{{c}}][{{n}}]', { a: {}, c: [1], n: 0 }), '[][][][0]');
  assert.equal(await run('{{u.name}}', { u: { name: 'Ян' } }), 'Ян');
});

test('прототипы недоступны: только собственные свойства, запрещённые имена отклоняются при компиляции', async () => {
  assert.equal(await run('{{a.length}}{{a.toString}}', { a: 'abc' }), '');
  await bad('{{__proto__.x}}', /запрещено/);
  await bad('{{a.constructor}}', /запрещено/);
  await bad('{{a-b}}', /не разобрать|недопустимое/);
});

test('if / unless / else, пустой массив ложен', async () => {
  const t = '{{#if x}}Да{{else}}Нет{{/if}}|{{#unless x}}U{{/unless}}';
  assert.equal(await run(t, { x: true }), 'Да|');
  assert.equal(await run(t, { x: [] }), 'Нет|U');
});

test('each: this, @index, @first, @last, @root, else, вложенные циклы', async () => {
  const t = '{{#each xs}}{{@index}}{{this}}{{#if @first}}F{{/if}}{{#if @last}}L{{/if}}{{@root.s}},{{else}}пусто{{/each}}';
  assert.equal(await run(t, { xs: ['a', 'b'], s: '!' }), '0aF!,1bL!,');
  assert.equal(await run(t, { xs: [] }), 'пусто');
  assert.equal(await run('{{#each a}}{{#each this}}{{this}}{{/each}};{{/each}}', { a: [[1, 2], [3]] }), '12;3;');
  await assert.rejects(run('{{#each a}}x{{/each}}', { a: 'str' }), TemplateError);
});

test('json безопасен для script и атрибутов', async () => {
  const out = await run('<script>var d = {{json d}};</script>', { d: { s: '</script><!--&', l: String.fromCharCode(0x2028) } });
  assert.ok(!out.includes('</script><!--'));
  assert.match(out, /\\u003c\/script\\u003e/);
  assert.match(out, /\\u2028/);
  assert.equal(jsonForScript(undefined), 'null');
  assert.equal(await run('<div data-x="{{json d}}"></div>', { d: { a: '"' } }), '<div data-x="{&quot;a&quot;:&quot;\\&quot;&quot;}"></div>');
});

test('контекст: script, style, on*, srcdoc, значения без кавычек, теги', async () => {
  await bad('<script>var a = {{x}};</script>', /script/);
  await bad('<script>{{{x}}}</script>', /script/);
  await bad('<style>a{color:{{x}}}</style>', /style/);
  await bad('<a onclick="f({{x}})">', /on/);
  await bad('<iframe srcdoc="{{x}}">', /недопустимая/);
  await bad('<p style="color:{{x}}">', /style/);
  await bad('<a title={{x}}>', /кавычках/);
  await bad('<{{x}}>', /внутри тега/);
  await bad('<a {{x}}>', /внутри тега/);
  assert.equal(await run('<a onclick="f({{json x}})">', { x: 1 }), '<a onclick="f(1)">');
  assert.equal(await run('<a title="{{x}}">', { x: '"' }), '<a title="&quot;">');
  // закрывающий тег и регистр
  await bad('<SCRIPT>{{x}}</SCRIPT>', /script/);
  assert.equal(await run('<script>1</script>{{x}}', { x: 'ok' }), '<script>1</script>ok');
  assert.equal(await run('<script>"</scriptx>"</script>{{x}}', { x: 'a' }), '<script>"</scriptx>"</script>a');
});

test('ссылки: схема проверяется, подстановка с префиксом в href запрещена', async () => {
  assert.equal(await run('<a href="{{u}}">', { u: 'javascript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="{{u}}">', { u: ' \tjava\nscript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="{{u}}">', { u: 'https://x.com/?a=1&b=2' }), '<a href="https://x.com/?a=1&amp;b=2">');
  assert.equal(await run('<a href="{{u}}">', { u: '/path' }), '<a href="/path">');
  assert.equal(await run('<img src="{{u}}">', { u: 'data:text/html,x' }), '<img src="#">');
  assert.equal(await run('<a href="/p/{{id}}">', { id: 'a b' }), '<a href="/p/a b">');
  await bad('<a href="{{u}}/x">', /схему/);
  assert.equal(sanitizeUrl('mailto:a@b.c'), 'mailto:a@b.c');
  assert.equal(sanitizeUrl('vbscript:x'), '#');
});

test('блоки не должны менять HTML-контекст', async () => {
  await bad('{{#if a}}<div class="{{/if}}">', /контекст/);
  await bad('{{#if a}}<script>{{else}}<p>{{/if}}', /контекст/);
  await bad('{{#each a}}<div class="{{/each}}">', /контекст/);
  await bad('<div {{#if a}}x{{/if}}>', /контекст/);
  assert.equal(await run('<div {{#if a}}hidden{{else}}hidden{{/if}}>', {}), '<div hidden>');
});

test('ошибки: незакрытые блоки, лишний else, шаблон оборван внутри тега', async () => {
  await bad('{{#if a}}', /не закрыт/);
  await bad('{{/if}}', /лишний/);
  await bad('{{else}}', /else/);
  await bad('{{a', /не закрыта/);
  await bad('<div class="x', /заканчивается внутри/);
  await bad('<!-- x', /заканчивается внутри/);
  await bad('<div>{{#if a}}x{{/each}}', /лишний или неверный/);
});

test('комментарии и номер строки в ошибках', async () => {
  assert.equal(await run('a{{! заметка }}b'), 'ab');
  await assert.rejects(compileTemplate('a\nb\n{{#if x}}', { name: 'p.html' }), (e) => e.line === 3 && /p\.html:3/.test(e.message));
});

test('перевод: ключ, параметры из контекста и литералы, экранирование', async () => {
  const calls = [];
  const env = { t: (k, p) => { calls.push([k, p]); return `<${k}:${p.name}:${p.n}>`; } };
  assert.equal(await run(`{{t 'hi' name=u.name n=3}}`, { u: { name: 'Ян' } }, env), '&lt;hi:Ян:3&gt;');
  assert.equal(await run(`{{t "x" name='a b'}}`, {}, env), '&lt;x:a b:undefined&gt;');
  assert.equal(await run(`{{t 'k'}}`), 'k'); // без t в env: ключ
  await bad('{{t hi}}', /кавычках/);
  await bad(`{{t 'k' __proto__=1}}`, /запрещено/);
});

test('макет и страницы: layout, content, head, частичные шаблоны, циклы и самовключение', async () => {
  const files = { a: '[{{x}}]{{> b}}', b: '<i>{{x}}</i>', loop: '{{> loop}}', p1: '{{> p2}}', p2: '{{> p1}}', lay: '{{layout "z"}}' };
  const resolvePartial = async (n) => { if (!(n in files)) throw new Error('нет'); return { id: n, source: files[n] }; };
  assert.equal(await run('{{> a}}', { x: '<' }, {}, { resolvePartial }), '[&lt;]<i>&lt;</i>');
  await bad('{{> loop}}', /сам себя/, { resolvePartial });
  await bad('{{> p1}}', /сам себя/, { resolvePartial });
  await bad('{{> lay}}', /layout/, { resolvePartial });
  await bad('{{> nope}}', /нет/, { resolvePartial });
  await bad('<a {{> b}}>', /внутри тега/, { resolvePartial });
  const page = await compileTemplate(`{{layout 'main'}}<h1>{{t 'a'}}</h1>`);
  assert.equal(page.layout, 'main');
  const lay = await compileTemplate('<head>{{head}}</head><body>{{@content}}</body>');
  assert.equal(lay.render({}, { head: '<title>T</title>', content: '<p>C</p>' }), '<head><title>T</title></head><body><p>C</p></body>');
  await bad('x{{layout "a"}}', /layout/);
  await bad('<a title="{{@content}}">', /нельзя вставлять/);
});

test('вспомогательные: escapeHtml', () => {
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
});

test('ревью: префикс ссылки, блоки, json в строках JS, загрузка кода, расхождения с браузером', async () => {
  await bad('<a href=" {{x}}">', /перед подстановкой/);
  await bad('<a href="\n  {{x}}">', /перед подстановкой/);
  await bad('<a href="j{{x}}">', /перед подстановкой/);
  assert.equal(await run('<a href="{{#if c}}/x{{/if}}{{y}}">', { c: false, y: 'javascript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="{{#each xs}}/{{/each}}{{y}}">', { xs: [], y: 'javascript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="/u/{{id}}">', { id: 'a&b' }), '<a href="/u/a&amp;b">');
  assert.equal(await run('<a href="mailto:{{m}}">', { m: 'a@b.c' }), '<a href="mailto:a@b.c">');
  assert.equal(await run('<a href="{{t \'k\'}}">', {}, { t: () => 'javascript:x' }), '<a href="#">');
  assert.equal(await run('<a href="{{#if c}}/x{{else}}/y{{/if}}{{id}}">', { c: true, id: '1' }), '<a href="/x1">');
  // json внутри строк JS
  for (const [src, x] of [["<script>var a='{{json x}}';</script>", "a'; alert(1); //"], ['<script>var a=`{{json x}}`;</script>', '${alert(1)}'], ["<a onclick=\"f('{{json x}}')\">", "a'); alert(1); //"]]) {
    const out = await run(src, { x });
    assert.ok(!/alert\(1\); \/\/"/.test(out.replace(/\u0027/g, '')) || !out.includes("'; alert"), out);
    assert.ok(!out.includes("a'") && !out.includes('${') && !out.includes('&#39;'), out);
  }
  await bad('<script src="{{x}}"></script>', /запрещены/);
  await bad('<base href="{{x}}">', /запрещены/);
  await bad('<link rel="stylesheet" href="{{x}}">', /запрещены/);
  for (const src of ['<!--> <script>var a={{x}};</script>', '<!-- a --!> x', '<script><!-- </script>', '<noscript><p></noscript>', '<xmp>a</xmp>', '<textarea>{{x}}</textarea>']) {
    if (src.startsWith('<textarea')) assert.equal(await run(src, { x: '</textarea><b>' }), '<textarea>&lt;/textarea&gt;&lt;b&gt;</textarea>');
    else await bad(src, /недопустимая|запрещён/);
  }
  assert.equal(await run('{{#each n}}x{{else}}пусто{{/each}}', { n: 0 }), 'пусто');
});

test('meta content: подстановки запрещены', async () => {
  await bad('<meta http-equiv="refresh" content="0;url={{y}}">', /meta/);
});
