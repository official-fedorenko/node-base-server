import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileTemplate, TemplateError, escapeHtml, jsonForScript, sanitizeUrl } from '../core/template.js';

const run = async (src, ctx = {}, env = {}, opts = {}) => (await compileTemplate(src, opts)).render(ctx, env);
const bad = (src, re, opts) => assert.rejects(compileTemplate(src, opts), (e) => e instanceof TemplateError && re.test(e.message));

test('output is escaped, raw is not, objects and missing values give an empty string', async () => {
  assert.equal(await run('<p>{{a}}</p>', { a: `<b>"x" & 'y'</b>` }), '<p>&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;</p>');
  assert.equal(await run('{{{a}}}', { a: '<b>' }), '<b>');
  assert.equal(await run('[{{a}}][{{b}}][{{c}}][{{n}}]', { a: {}, c: [1], n: 0 }), '[][][][0]');
  assert.equal(await run('{{u.name}}', { u: { name: 'Ян' } }), 'Ян');
});

test('prototypes are inaccessible: own properties only, forbidden names are rejected at compile time', async () => {
  assert.equal(await run('{{a.length}}{{a.toString}}', { a: 'abc' }), '');
  await bad('{{__proto__.x}}', /forbidden/);
  await bad('{{a.constructor}}', /forbidden/);
  await bad('{{a-b}}', /cannot parse|invalid name/);
});

test('if / unless / else, an empty array is false', async () => {
  const t = '{{#if x}}Yes{{else}}No{{/if}}|{{#unless x}}U{{/unless}}';
  assert.equal(await run(t, { x: true }), 'Yes|');
  assert.equal(await run(t, { x: [] }), 'No|U');
});

test('each: this, @index, @first, @last, @root, else, nested loops', async () => {
  const t = '{{#each xs}}{{@index}}{{this}}{{#if @first}}F{{/if}}{{#if @last}}L{{/if}}{{@root.s}},{{else}}empty{{/each}}';
  assert.equal(await run(t, { xs: ['a', 'b'], s: '!' }), '0aF!,1bL!,');
  assert.equal(await run(t, { xs: [] }), 'empty');
  assert.equal(await run('{{#each a}}{{#each this}}{{this}}{{/each}};{{/each}}', { a: [[1, 2], [3]] }), '12;3;');
  await assert.rejects(run('{{#each a}}x{{/each}}', { a: 'str' }), TemplateError);
});

test('json is safe for script and attributes', async () => {
  const out = await run('<script>var d = {{json d}};</script>', { d: { s: '</script><!--&', l: String.fromCharCode(0x2028) } });
  assert.ok(!out.includes('</script><!--'));
  assert.match(out, /\\u003c\/script\\u003e/);
  assert.match(out, /\\u2028/);
  assert.equal(jsonForScript(undefined), 'null');
  assert.equal(await run('<div data-x="{{json d}}"></div>', { d: { a: '"' } }), '<div data-x="{&quot;a&quot;:&quot;\\&quot;&quot;}"></div>');
});

test('context: script, style, on*, srcdoc, unquoted values, tags', async () => {
  await bad('<script>var a = {{x}};</script>', /script/);
  await bad('<script>{{{x}}}</script>', /script/);
  await bad('<style>a{color:{{x}}}</style>', /style/);
  await bad('<a onclick="f({{x}})">', /on/);
  await bad('<iframe srcdoc="{{x}}">', /unsupported/);
  await bad('<p style="color:{{x}}">', /style/);
  await bad('<a title={{x}}>', /quoted/);
  await bad('<{{x}}>', /inside a tag/);
  await bad('<a {{x}}>', /inside a tag/);
  assert.equal(await run('<a onclick="f({{json x}})">', { x: 1 }), '<a onclick="f(1)">');
  assert.equal(await run('<a title="{{x}}">', { x: '"' }), '<a title="&quot;">');
  // closing tag and letter case
  await bad('<SCRIPT>{{x}}</SCRIPT>', /script/);
  assert.equal(await run('<script>1</script>{{x}}', { x: 'ok' }), '<script>1</script>ok');
  assert.equal(await run('<script>"</scriptx>"</script>{{x}}', { x: 'a' }), '<script>"</scriptx>"</script>a');
});

test('links: the scheme is checked, a substitution with a prefix in href is forbidden', async () => {
  assert.equal(await run('<a href="{{u}}">', { u: 'javascript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="{{u}}">', { u: ' \tjava\nscript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="{{u}}">', { u: 'https://x.com/?a=1&b=2' }), '<a href="https://x.com/?a=1&amp;b=2">');
  assert.equal(await run('<a href="{{u}}">', { u: '/path' }), '<a href="/path">');
  assert.equal(await run('<img src="{{u}}">', { u: 'data:text/html,x' }), '<img src="#">');
  assert.equal(await run('<a href="/p/{{id}}">', { id: 'a b' }), '<a href="/p/a b">');
  await bad('<a href="{{u}}/x">', /scheme/);
  assert.equal(sanitizeUrl('mailto:a@b.c'), 'mailto:a@b.c');
  assert.equal(sanitizeUrl('vbscript:x'), '#');
});

test('links: protocol-relative addresses and raw output in attributes are refused', async () => {
  assert.equal(await run('<a href="{{u}}">', { u: '//evil.com' }), '<a href="#">');
  assert.equal(await run('<a href="{{u}}">', { u: '\\\\evil.com' }), '<a href="#">');
  assert.equal(await run('<a href="{{u}}">', { u: '/\\evil.com' }), '<a href="#">');
  assert.equal(await run('<a href="/{{u}}">', { u: '/evil.com' }), '<a href="/">');
  assert.equal(await run('<a href="/{{u}}">', { u: 'about' }), '<a href="/about">');
  await bad('<a href="{{{u}}}">', /raw output/);
  await bad('<p title="{{{u}}}">', /raw output/);
  assert.equal(await run('<p>{{{u}}}</p>', { u: '<b>x</b>' }), '<p><b>x</b></p>');
});

test('comments cannot hide anything from the checks, and cannot glue a link into //host', async () => {
  assert.equal(await run('<p>a{{! x }}b</p>', {}), '<p>ab</p>');
  await bad('<scr{{! x }}ipt>{{x}}</script>', /only \{\{json/); // still a <script>: the comment did not hide it
  assert.equal(await run('<ifr{{! }}ame>', {}).catch((e) => e.message).then((r) => /iframe|forbidden/i.test(r)), true);
  assert.equal(await run('<a href="/{{a}}{{b}}">', { a: '', b: '/evil.com' }), '<a href="/">');
  assert.equal(await run('<a href="{{#if x}}/{{/if}}{{b}}">', { x: true, b: '/evil.com' }), '<a href="/">');
  assert.equal(await run('<a href="{{#if x}}/{{/if}}{{b}}">', { x: true, b: 'javascript:alert(1)' }), '<a href="/#">');
  assert.equal(await run('<a href="/{{a}}/{{b}}">', { a: 'x', b: 'y' }), '<a href="/x/y">', 'text between substitutions resets it');
});

test('links: nothing loads code through script, use or SVG animation; a slash followed by a tab is still a slash', async () => {
  await bad('<svg><script href="{{x}}"></script></svg>', /forbidden/);
  await bad('<svg><script xlink:href="{{x}}"></script></svg>', /forbidden/);
  await bad('<svg><use href="{{x}}"/></svg>', /forbidden/);
  await bad('<svg><set attributeName="href" to="{{y}}"/></svg>', /forbidden/);
  await bad('<svg><animate attributeName="href" values="{{y}}"/></svg>', /forbidden/);
  assert.equal(await run('<a href="/\t{{x}}">', { x: '/evil' }), '<a href="/\t">');
  assert.equal(await run('<a href="/\n{{x}}">', { x: '/evil' }), '<a href="/\n">');
});

test('blocks must not change the HTML context', async () => {
  await bad('{{#if a}}<div class="{{/if}}">', /context/);
  await bad('{{#if a}}<script>{{else}}<p>{{/if}}', /context/);
  await bad('{{#each a}}<div class="{{/each}}">', /context/);
  await bad('<div {{#if a}}x{{/if}}>', /context/);
  assert.equal(await run('<div {{#if a}}hidden{{else}}hidden{{/if}}>', {}), '<div hidden>');
});

test('errors: unclosed blocks, stray else, template cut off inside a tag', async () => {
  await bad('{{#if a}}', /unclosed block/);
  await bad('{{/if}}', /unexpected/);
  await bad('{{else}}', /else/);
  await bad('{{a', /unclosed substitution/);
  await bad('<div class="x', /ends inside/);
  await bad('<!-- x', /ends inside/);
  await bad('<div>{{#if a}}x{{/each}}', /unexpected or mismatched/);
});

test('comments and the line number in errors', async () => {
  assert.equal(await run('a{{! note }}b'), 'ab');
  await assert.rejects(compileTemplate('a\nb\n{{#if x}}', { name: 'p.html' }), (e) => e.line === 3 && /p\.html:3/.test(e.message));
});

test('translation: key, parameters from the context and literals, escaping', async () => {
  const calls = [];
  const env = { t: (k, p) => { calls.push([k, p]); return `<${k}:${p.name}:${p.n}>`; } };
  assert.equal(await run(`{{t 'hi' name=u.name n=3}}`, { u: { name: 'Ян' } }, env), '&lt;hi:Ян:3&gt;');
  assert.equal(await run(`{{t "x" name='a b'}}`, {}, env), '&lt;x:a b:undefined&gt;');
  assert.equal(await run(`{{t 'k'}}`), 'k'); // no t in env: the key
  await bad('{{t hi}}', /quoted/);
  await bad(`{{t 'k' __proto__=1}}`, /forbidden/);
});

test('layout and pages: layout, content, head, partials, cycles and self-inclusion', async () => {
  const files = { a: '[{{x}}]{{> b}}', b: '<i>{{x}}</i>', loop: '{{> loop}}', p1: '{{> p2}}', p2: '{{> p1}}', lay: '{{layout "z"}}' };
  const resolvePartial = async (n) => { if (!(n in files)) throw new Error('none'); return { id: n, source: files[n] }; };
  assert.equal(await run('{{> a}}', { x: '<' }, {}, { resolvePartial }), '[&lt;]<i>&lt;</i>');
  await bad('{{> loop}}', /includes itself/, { resolvePartial });
  await bad('{{> p1}}', /includes itself/, { resolvePartial });
  await bad('{{> lay}}', /layout/, { resolvePartial });
  await bad('{{> nope}}', /none/, { resolvePartial });
  await bad('<a {{> b}}>', /inside a tag/, { resolvePartial });
  const page = await compileTemplate(`{{layout 'main'}}<h1>{{t 'a'}}</h1>`);
  assert.equal(page.layout, 'main');
  const lay = await compileTemplate('<head>{{head}}</head><body>{{@content}}</body>');
  assert.equal(lay.render({}, { head: '<title>T</title>', content: '<p>C</p>' }), '<head><title>T</title></head><body><p>C</p></body>');
  await bad('x{{layout "a"}}', /layout/);
  await bad('<a title="{{@content}}">', /cannot be inserted/);
});

test('helpers: escapeHtml', () => {
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
});

test('review: link prefix, blocks, json in JS strings, code loading, divergences from the browser', async () => {
  await bad('<a href=" {{x}}">', /before the substitution/);
  await bad('<a href="\n  {{x}}">', /before the substitution/);
  await bad('<a href="j{{x}}">', /before the substitution/);
  assert.equal(await run('<a href="{{#if c}}/x{{/if}}{{y}}">', { c: false, y: 'javascript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="{{#each xs}}/{{/each}}{{y}}">', { xs: [], y: 'javascript:alert(1)' }), '<a href="#">');
  assert.equal(await run('<a href="/u/{{id}}">', { id: 'a&b' }), '<a href="/u/a&amp;b">');
  assert.equal(await run('<a href="mailto:{{m}}">', { m: 'a@b.c' }), '<a href="mailto:a@b.c">');
  assert.equal(await run('<a href="{{t \'k\'}}">', {}, { t: () => 'javascript:x' }), '<a href="#">');
  assert.equal(await run('<a href="{{#if c}}/x{{else}}/y{{/if}}{{id}}">', { c: true, id: '1' }), '<a href="/x1">');
  // json inside JS strings
  for (const [src, x] of [["<script>var a='{{json x}}';</script>", "a'; alert(1); //"], ['<script>var a=`{{json x}}`;</script>', '${alert(1)}'], ["<a onclick=\"f('{{json x}}')\">", "a'); alert(1); //"]]) {
    const out = await run(src, { x });
    assert.ok(!/alert\(1\); \/\/"/.test(out.replace(/\u0027/g, '')) || !out.includes("'; alert"), out);
    assert.ok(!out.includes("a'") && !out.includes('${') && !out.includes('&#39;'), out);
  }
  await bad('<script src="{{x}}"></script>', /forbidden/);
  await bad('<base href="{{x}}">', /forbidden/);
  await bad('<link rel="stylesheet" href="{{x}}">', /forbidden/);
  for (const src of ['<!--> <script>var a={{x}};</script>', '<!-- a --!> x', '<script><!-- </script>', '<noscript><p></noscript>', '<xmp>a</xmp>', '<textarea>{{x}}</textarea>']) {
    if (src.startsWith('<textarea')) assert.equal(await run(src, { x: '</textarea><b>' }), '<textarea>&lt;/textarea&gt;&lt;b&gt;</textarea>');
    else await bad(src, /unsupported|forbidden/);
  }
  assert.equal(await run('{{#each n}}x{{else}}empty{{/each}}', { n: 0 }), 'empty');
});

test('meta content: substitutions are forbidden', async () => {
  await bad('<meta http-equiv="refresh" content="0;url={{y}}">', /meta/);
});
