import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { PassThrough } from 'node:stream';
import { installFromGithub, removeTheme, restoreFromLock, listInstalled, readThemeLock, ThemeInstallError, LIMITS } from '../core/themes-install.js';
import { scanThemes } from '../core/themes.js';
import { main } from '../core/setup/index.js';

const META = { name: 'sunset', title: 'Sunset', version: '1.0.0', kind: ['site', 'admin'] };
const GOOD = {
  'theme.json': JSON.stringify(META),
  'views/layouts/base.html': '<!doctype html><html><head>{{head}}</head><body>{{> toasts}}{{@content}}</body></html>',
  'views/partials/toasts.html': '{{#each toasts}}<p>{{text}}</p>{{/each}}',
  'public/site.css': 'body { color: #123; }',
  'public/admin.css': 'body { color: #321; }',
};

function project() {
  const root = mkdtempSync(join(tmpdir(), 'nbs-themes-'));
  const config = { root, dirs: { themes: join(root, 'themes') } };
  mkdirSync(config.dirs.themes);
  return { root, config, done: () => rmSync(root, { recursive: true, force: true }) };
}
function put(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const f = join(dir, ...rel.split('/'));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, body);
  }
}
const TAGS = [{ name: 'v1.2.0', sha: 'a'.repeat(40) }, { name: 'v1.10.0', sha: 'b'.repeat(40) }];
/** A fake git: "clones" a prepared set of files (or runs a function that fills the folder). */
function fakeGit(files, { tags = TAGS } = {}) {
  const calls = [];
  const fill = (dir) => { mkdirSync(dir, { recursive: true }); if (typeof files === 'function') files(dir); else put(dir, files); };
  return {
    calls,
    lsRemoteTags: async (url) => { calls.push(['tags', url]); return tags; },
    clone: async (url, ref, dir) => { calls.push(['clone', url, ref]); fill(dir); return 'c'.repeat(40); },
    fetchSha: async (url, sha, dir) => { calls.push(['fetch', url, sha]); fill(dir); return sha; },
  };
}
const URL = 'https://github.com/someone/theme-sunset';
const install = (p, files, extra = {}) => installFromGithub(p.config, URL, { coreVersion: '0.1.0', deps: { git: fakeGit(files) }, ...extra });
const rejects = (p, files, re) => assert.rejects(install(p, files), (e) => e instanceof ThemeInstallError && re.test(e.message) && !e.message.includes('\n'), `${re}`);
const noTemp = (p) => assert.ok(!readdirSync(p.config.dirs.themes).some((n) => n.startsWith('.')), 'no temporary folders left');

test('install: tag choice, whitelisted copy only, source and lock recorded, theme usable by the scanner', async () => {
  const p = project();
  try {
    const git = fakeGit({ ...GOOD, 'README.md': '# hi', 'package.json': '{}', 'server.js': 'process.exit(1)', 'src/x.js': '1', 'theme.json': JSON.stringify({ ...META, evil: 'x', core: '>=0.1.0 <1.0.0' }) });
    const res = await installFromGithub(p.config, URL, { coreVersion: '0.1.0', deps: { git } });
    assert.deepEqual(git.calls.map((c) => c[0]), ['tags', 'clone']);
    assert.equal(git.calls[1][2], 'v1.10.0', 'the newest tag by version, not by text');
    assert.deepEqual(res.source, { type: 'github', url: URL, tag: 'v1.10.0', sha: 'c'.repeat(40) });
    const dir = join(p.config.dirs.themes, 'sunset');
    assert.deepEqual(readdirSync(dir).sort(), ['public', 'theme.json', 'views']);
    assert.ok(existsSync(join(dir, 'views', 'partials', 'toasts.html')));
    assert.ok(!('evil' in JSON.parse(readFileSync(join(dir, 'theme.json'), 'utf8'))), 'unknown theme.json keys are dropped');
    assert.equal(scanThemes(p.config.dirs.themes).get('sunset').core, '>=0.1.0 <1.0.0');
    assert.deepEqual((await readThemeLock(p.root)).themes.sunset, res.source);
    assert.deepEqual((await listInstalled(p.config)).map((t) => [t.name, t.source.type]), [['sunset', 'github']]);
    noTemp(p);

    const pinned = fakeGit(GOOD);
    await installFromGithub(p.config, `${URL}@v1.2.0`, { deps: { git: pinned } });
    assert.deepEqual(pinned.calls.map((c) => c[0]), ['clone']);
    assert.equal(pinned.calls[0][2], 'v1.2.0');
    const noTags = fakeGit(GOOD, { tags: [] });
    await installFromGithub(p.config, URL, { deps: { git: noTags } });
    assert.equal(noTags.calls[1][2], null, 'no tags: the main branch');
    await assert.rejects(installFromGithub(p.config, 'https://example.com/a/b', { deps: { git } }), /Module address/);
    await assert.rejects(installFromGithub(p.config, 'git@github.com:a/b', { deps: { git } }), /Module address/);
  } finally { p.done(); }
});

test('install: an update replaces the theme; a failed install leaves the old one untouched; default is refused', async () => {
  const p = project();
  try {
    await install(p, GOOD);
    const css = join(p.config.dirs.themes, 'sunset', 'public', 'site.css');
    await install(p, { ...GOOD, 'theme.json': JSON.stringify({ ...META, version: '1.1.0' }), 'public/site.css': 'body { color: red; }' });
    assert.equal(scanThemes(p.config.dirs.themes).get('sunset').version, '1.1.0');
    assert.match(readFileSync(css, 'utf8'), /red/);
    noTemp(p);

    await rejects(p, { ...GOOD, 'theme.json': JSON.stringify({ ...META, version: '9.9.9' }), 'public/site.css': '@import url("https://evil.example/x.css");' }, /site\.css/);
    assert.equal(scanThemes(p.config.dirs.themes).get('sunset').version, '1.1.0', 'the old theme is intact');
    assert.match(readFileSync(css, 'utf8'), /red/);
    noTemp(p);

    // A hand-made local theme of the same name is NOT replaced: it is not ours to delete.
    put(join(p.config.dirs.themes, 'local'), { 'theme.json': JSON.stringify({ ...META, name: 'local' }), 'views/keep.html': 'x' });
    await rejects(p, { ...GOOD, 'theme.json': JSON.stringify({ ...META, name: 'local' }) }, /was not installed from GitHub/);
    assert.ok(existsSync(join(p.config.dirs.themes, 'local', 'views', 'keep.html')));

    put(join(p.config.dirs.themes, 'default'), { 'theme.json': JSON.stringify({ ...META, name: 'default' }), 'views/keep.html': 'x' });
    await rejects(p, { ...GOOD, 'theme.json': JSON.stringify({ ...META, name: 'default' }) }, /"default" is reserved/);
    assert.ok(existsSync(join(p.config.dirs.themes, 'default', 'views', 'keep.html')));
  } finally { p.done(); }
});

test('install: theme.json problems and the core range', async () => {
  const p = project();
  try {
    const only = (obj) => ({ ...GOOD, 'theme.json': typeof obj === 'string' ? obj : JSON.stringify(obj) });
    await rejects(p, { ...GOOD, 'theme.json': undefined } && Object.fromEntries(Object.entries(GOOD).filter(([k]) => k !== 'theme.json')), /no theme\.json/);
    await rejects(p, only('{ not json'), /invalid JSON/);
    await rejects(p, only('[]'), /must be an object/);
    await rejects(p, only({ ...META, name: undefined }), /"name"/);
    await rejects(p, only({ ...META, name: '../evil' }), /"name"/);
    await rejects(p, only({ ...META, name: 'Sunset' }), /"name"/);
    await rejects(p, only({ ...META, name: 'a'.repeat(33) }), /"name"/);
    await rejects(p, only({ ...META, title: '<b>x</b>' }), /title/);
    await rejects(p, only({ ...META, version: 'one' }), /version/);
    await rejects(p, only({ ...META, kind: 'mobile' }), /kind/);
    await rejects(p, only({ ...META, modes: ['blue'] }), /modes/);
    await rejects(p, only({ ...META, styles: { site: ['../x.css'] } }), /styles/);
    await rejects(p, only({ ...META, pages: { templates: { Bad: {} } } }), /pages/);
    await rejects(p, only({ ...META, core: '>=2.0.0' }), /needs core >=2\.0\.0, this is 0\.1\.0/);
    await rejects(p, only({ ...META, core: 'nonsense' }), /core/);
    await rejects(p, only({ ...META, core: 5 }), /core/);
    assert.equal((await install(p, only({ ...META, core: '>=0.1.0 <1.0.0' }))).name, 'sunset');
    assert.deepEqual(readdirSync(p.config.dirs.themes).filter((n) => !n.startsWith('.')), ['sunset']);
  } finally { p.done(); }
});

test('install: every rejection rule names the file', async () => {
  const p = project();
  try {
    const add = (files) => ({ ...GOOD, ...files });
    // file types
    await rejects(p, add({ 'public/app.js': 'alert(1)' }), /public\/app\.js: the file type "\.js" is not allowed/);
    await rejects(p, add({ 'public/page.html': '<p>' }), /public\/page\.html: .*"\.html"/);
    await rejects(p, add({ 'public/tool.exe': 'MZ' }), /public\/tool\.exe/);
    await rejects(p, add({ 'public/README': 'x' }), /public\/README: .*"\(none\)"/);
    await rejects(p, add({ 'views/x.js': '1' }), /views\/x\.js: .*only \.html/);
    await rejects(p, add({ 'views/x.txt': '1' }), /views\/x\.txt/);
    // a .gitkeep placeholder is skipped, not an error, and not copied
    assert.ok(!existsSync(join(p.config.dirs.themes, (await install(p, add({ 'views/.gitkeep': '', 'public/img/.gitkeep': '' }))).name, 'views', '.gitkeep')));
    // path rules
    await rejects(p, add({ 'public/.hidden.css': 'a{}' }), /\.hidden\.css: the file name is not allowed/);
    await rejects(p, add({ 'public/a b.css': 'a{}' }), /a b\.css: the file name is not allowed/);
    await rejects(p, add({ 'public/ключ.css': 'a{}' }), /the file name is not allowed/);
    await rejects(p, add({ 'public/con.css': 'a{}' }), /con\.css: the file name is not allowed/);
    await rejects(p, add({ 'public/NUL.txt': 'a' }), /NUL\.txt: the file name is not allowed/);
    await rejects(p, add({ 'public/a/..b/x.css': 'a{}' }), /the file name is not allowed|\.\.b/);
    const cs = (() => { const d = mkdtempSync(join(tmpdir(), 'nbs-case-')); try { writeFileSync(join(d, 'a'), '1'); writeFileSync(join(d, 'A'), '2'); return readdirSync(d).length === 2; } finally { rmSync(d, { recursive: true, force: true }); } })();
    if (cs) await rejects(p, add({ 'public/Logo.png': 'x', 'public/logo.PNG': 'y' }), /differs from it only by letter case/);
    else console.log('# letter-case case skipped: case-insensitive file system');
    await rejects(p, add({ 'public/a/b/c/d/e/f.css': 'a{}' }), /deeper than 6/);
    assert.equal((await install(p, add({ 'public/a/b/c/d/e.css': 'a{}' }))).name, 'sunset', 'depth 6 is fine');
    // template compile
    await rejects(p, add({ 'views/broken.html': '{{#if x}}never closed' }), /views\/broken\.html: the template does not compile/);
    await rejects(p, add({ 'views/partials/bad.html': '<a href="{{x}}onclick">{{#each}}' }), /views\/partials\/bad\.html/);
    await rejects(p, add({ 'views/evil.html': '<script>var a = {{x}};</script>' }), /views\/evil\.html: <script> is not allowed/);
    await rejects(p, add({ 'views/evil.html': '<p>{{{x}}}</p>' }), /views\/evil\.html: raw output/);
    await rejects(p, add({ 'views/evil.html': '<p onclick="a()">x</p>' }), /views\/evil\.html: event attributes/);
    await rejects(p, add({ 'views/evil.html': '<a href="/{{x' }), /views\/evil\.html: the template does not compile/);
    for (const html of ['<p style="background:url(javascript:1)">x</p>', '<p style="background:url(//evil.example/x.png)">x</p>', '<!doctype html [ <a title=" ]><img src=x onerror=alert(1) x="">', "<!-- <a title=\" --><img src=x onerror=alert(1) x=\"\">", "<! <a title=\" ><img src=x onerror=alert(1)>", "<?php <a title=\" ?><img src=x onerror=alert(1)>", "<textarea><a title=\"</textarea><img src=x onerror=alert(1) x=\"\">", "<style>a{}</style>", "<title>x</title>", "<img src=x o{{#if a}}{{/if}}nerror=alert(1)>", "<scr{{#if a}}{{/if}}ipt>alert(1)</scr{{#if a}}{{/if}}ipt>", "<a hr{{#if a}}{{/if}}ef=\"javascript:alert(1)\">x</a>", "<a href=\"/\\evil.example/\">x</a>", "<a href=\"\\\\evil.example/\">x</a>", "<img srcset=\"//evil.example/x 1x\">", "<link rel=stylesheet href=\"https://evil.example/a.css\">", '<svg/onload=alert(1)>', '<a href="x"onclick="x">', '<a title=">" onclick="x">', '<scr{{! c }}ipt>1</script>', '<a href="javascript:alert(1)">', '<a href="&#106;avascript:x">', '<a href=" jav&Tab;ascript:x">', '<form action="data:text/html,x">', '<meta http-equiv="refresh" content="0;url=/x">', '<svg><s:script>1</s:script></svg>', '<svg><set attributeName="href" to="x"/></svg>', '<a href="//evil.example/">', '<iframe src="/x"></iframe>']) {
      await rejects(p, add({ 'views/evil.html': html }), /views\/evil\.html/);
    }
    assert.equal((await install(p, add({ 'views/ok.html': '<a href="/x" title="a > b" class="c">{{! note }}<a href="https://example.com/{{x}}">y</a></a>' }))).name, 'sunset', 'ordinary links and a ">" inside a quoted value are fine');
    for (const svg of ['<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>1</s:script></svg>', '<svg><a xlink:href="&#106;avascript:1"/></svg>', '<svg><a href="https://evil.example/"/></svg>', '<!DOCTYPE svg [<!ENTITY a "b">]><svg/>']) {
      await rejects(p, add({ 'public/x.svg': svg }), /public\/x\.svg/);
    }
    await rejects(p, add({ 'views/utf.html': Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe]) }), /views\/utf\.html: .*UTF-8/);
    // css and svg
    await rejects(p, add({ 'public/site.css': '@import url("https://x.example/a.css");' }), /public\/site\.css: @import of an external/);
    await rejects(p, add({ 'public/site.css': "@import 'http://x.example/a.css';" }), /@import of an external/);
    await rejects(p, add({ 'public/site.css': '@import "//x.example/a.css";' }), /@import of an external/);
    await rejects(p, add({ 'public/site.css': '/* ok */ @IMPORT url(https://x.example/a.css);' }), /@import of an external/);
    await rejects(p, add({ 'public/site.css': 'a { width: expression(alert(1)); }' }), /expression\(/);
    await rejects(p, add({ 'public/site.css': 'a { background: url(javascript:alert(1)); }' }), /javascript:/);
    assert.equal((await install(p, add({ 'public/site.css': '@import "local.css"; a { background: url(img.png); }' }))).name, 'sunset', 'a local import is fine');
    await rejects(p, add({ 'public/i.svg': '<svg><script>alert(1)</script></svg>' }), /public\/i\.svg: <script>/);
    await rejects(p, add({ 'public/i.svg': '<svg onload="alert(1)"></svg>' }), /public\/i\.svg: event attributes/);
    await rejects(p, add({ 'public/i.svg': '<svg><foreignObject><p/></foreignObject></svg>' }), /foreignObject/);
    assert.equal((await install(p, add({ 'public/i.svg': '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>', 'public/f.woff2': Buffer.from([1, 2, 3]), 'public/robots.txt': 'x' }))).name, 'sunset');
    noTemp(p);
  } finally { p.done(); }
});

test('install: limits (files, one file, total size) and non-regular files', async () => {
  const p = project();
  try {
    const many = { ...GOOD };
    for (let i = 0; i < LIMITS.files; i++) many[`public/f${i}.txt`] = 'x';
    await rejects(p, many, /more than 300 files/);
    await rejects(p, { ...GOOD, 'public/big.png': Buffer.alloc(LIMITS.fileBytes + 1) }, /public\/big\.png: the file is larger than 2 MB/);
    const total = { ...GOOD };
    for (let i = 0; i < 6; i++) total[`public/p${i}.png`] = Buffer.alloc(1_900_000);
    await rejects(p, total, /larger than 10 MB/);
    assert.equal((await install(p, { ...GOOD, 'public/ok.png': Buffer.alloc(LIMITS.fileBytes) })).name, 'sunset', 'exactly 2 MB is fine');

    // a symbolic link and a hard link
    const link = (make) => (dir) => { put(dir, GOOD); make(dir); };
    const canLink = (() => { const d = mkdtempSync(join(tmpdir(), 'nbs-link-')); try { writeFileSync(join(d, 'a'), '1'); symlinkSync(join(d, 'a'), join(d, 'b')); return true; } catch { return false; } finally { rmSync(d, { recursive: true, force: true }); } })();
    if (canLink) await assert.rejects(install(p, link((d) => { writeFileSync(join(d, 'secret'), 'x'); symlinkSync(join(d, 'secret'), join(d, 'public', 'l.css')); })), /l\.css: symbolic links are not allowed/);
    else console.log('# symlink case skipped: not permitted here');
    await assert.rejects(install(p, link((d) => linkSync(join(d, 'public', 'site.css'), join(d, 'public', 'copy.css')))), /copy\.css: hard links are not allowed/);
    noTemp(p);
  } finally { p.done(); }
});

test('lock: written on install, restored by commit SHA on a clean clone, bad entries refused', async () => {
  const p = project();
  try {
    await install(p, GOOD);
    assert.deepEqual(Object.keys((await readThemeLock(p.root)).themes), ['sunset']);
    rmSync(join(p.config.dirs.themes, 'sunset'), { recursive: true });
    const git = fakeGit(GOOD);
    assert.deepEqual(await restoreFromLock(p.config, { coreVersion: '0.1.0', deps: { git } }), ['sunset']);
    assert.deepEqual(git.calls[0], ['fetch', URL, 'c'.repeat(40)]);
    assert.ok(existsSync(join(p.config.dirs.themes, 'sunset', 'theme.json')));
    assert.deepEqual(await restoreFromLock(p.config, { deps: { git: fakeGit(GOOD) } }), [], 'nothing missing, nothing fetched');
    rmSync(join(p.config.dirs.themes, 'sunset'), { recursive: true });
    await assert.rejects(restoreFromLock(p.config, { deps: { git: fakeGit({ ...GOOD, 'theme.json': JSON.stringify({ ...META, name: 'other' }) }) } }), /is "other", not "sunset"/);
    assert.ok(!existsSync(join(p.config.dirs.themes, 'sunset')) && !existsSync(join(p.config.dirs.themes, 'other')));
    for (const bad of [{ themes: { default: { type: 'github', url: URL, tag: null, sha: 'a'.repeat(40) } } }, { themes: { x: { type: 'github', url: 'https://evil.example/a/b', tag: null, sha: 'a'.repeat(40) } } }, { themes: { x: { type: 'github', url: URL, tag: null, sha: 'zz' } } }, []]) {
      writeFileSync(join(p.root, 'themes.lock'), JSON.stringify(bad));
      await assert.rejects(readThemeLock(p.root), /themes\.lock/);
    }
  } finally { p.done(); }
});

test('remove: default, selected, unknown and hand-made themes are refused; an installed one is removed with its lock entry', async () => {
  const p = project();
  try {
    put(join(p.config.dirs.themes, 'default'), { 'theme.json': JSON.stringify({ ...META, name: 'default' }) });
    put(join(p.config.dirs.themes, 'mine'), { 'theme.json': JSON.stringify({ ...META, name: 'mine' }) });
    await install(p, GOOD);
    await assert.rejects(removeTheme(p.config, 'default'), /cannot be removed/);
    await assert.rejects(removeTheme(p.config, '../x'), /invalid theme name/);
    await assert.rejects(removeTheme(p.config, 'nope'), /is not installed/);
    await assert.rejects(removeTheme(p.config, 'sunset', { inUse: ['sunset'] }), /is selected; select another theme first/);
    await assert.rejects(removeTheme(p.config, 'mine'), /not installed from GitHub/);
    assert.ok(existsSync(join(p.config.dirs.themes, 'mine')) && existsSync(join(p.config.dirs.themes, 'sunset')));
    await removeTheme(p.config, 'sunset', { inUse: ['default'] });
    assert.ok(!existsSync(join(p.config.dirs.themes, 'sunset')));
    assert.deepEqual((await readThemeLock(p.root)).themes, {});
  } finally { p.done(); }
});

// --- setup.js theme ---------------------------------------------------------------------------
function capture() {
  let text = '';
  const stream = new PassThrough();
  stream.on('data', (c) => { text += c; });
  return { stream, get text() { return text; } };
}
const run = async (p, args, deps) => {
  const o = capture();
  const code = await main(args, { root: p.root, env: {}, stdin: new PassThrough(), stdout: o.stream, deps });
  return { code, text: o.text };
};

test('setup.js theme: list, install, remove, selected theme refused, usage errors; install restores from themes.lock', async () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'package.json'), JSON.stringify({ name: 'x', version: '0.1.0' }));
    put(join(p.config.dirs.themes, 'default'), { 'theme.json': JSON.stringify({ ...META, name: 'default', title: 'Default' }) });
    const o = capture();
    assert.equal(await main(['--yes'], { root: p.root, env: {}, stdin: new PassThrough(), stdout: o.stream }), 0, o.text);

    let r = await run(p, ['theme', 'list']);
    assert.equal(r.code, 0);
    assert.match(r.text, /default {2}Default {2}1\.0\.0 {2}bundled/);

    const git = fakeGit(GOOD);
    r = await run(p, ['theme', 'install', URL], { git });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /controls the HTML of every page/);
    assert.match(r.text, /Theme "sunset" \(Sunset\) 1\.0\.0 installed/);
    r = await run(p, ['theme', 'list']);
    assert.match(r.text, /sunset {2}Sunset {2}1\.0\.0 {2}https:\/\/github\.com\/someone\/theme-sunset@v1\.10\.0/);

    // the theme is selected: removal is refused until another one is chosen
    const { openDatabases } = await import('../core/db/index.js');
    const { loadConfig } = await import('../config.js');
    const db = await openDatabases(loadConfig({ root: p.root, env: {} }), { debug() {}, info() {}, warn() {}, error() {} });
    await db.sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('theme.admin', 'sunset', 1)");
    await db.close();
    r = await run(p, ['theme', 'remove', 'sunset']);
    assert.equal(r.code, 1);
    assert.match(r.text, /is selected; select another theme first/);
    assert.match((await run(p, ['theme', 'list'])).text, /\(in use: admin\)/);
    const db2 = await openDatabases(loadConfig({ root: p.root, env: {} }), { debug() {}, info() {}, warn() {}, error() {} });
    await db2.sqlite.run("DELETE FROM settings WHERE key = 'theme.admin'");
    await db2.close();

    r = await run(p, ['theme', 'remove', 'default']);
    assert.equal(r.code, 1);
    assert.match(r.text, /cannot be removed/);

    // a clean clone: the folder is gone, themes.lock stays, "install" brings it back
    rmSync(join(p.config.dirs.themes, 'sunset'), { recursive: true });
    r = await run(p, ['install'], { git: fakeGit(GOOD) });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Themes installed from themes\.lock: sunset/);
    assert.ok(existsSync(join(p.config.dirs.themes, 'sunset', 'theme.json')));

    r = await run(p, ['theme', 'remove', 'sunset']);
    assert.equal(r.code, 0, r.text);
    assert.ok(!existsSync(join(p.config.dirs.themes, 'sunset')));

    for (const args of [['theme'], ['theme', 'install'], ['theme', 'bogus'], ['theme', 'remove']]) {
      r = await run(p, args);
      assert.equal(r.code, 1);
      assert.match(r.text, /Usage: node setup\.js theme/);
    }
    r = await run(p, ['theme', 'install', 'https://example.com/x/y']);
    assert.equal(r.code, 1);
    assert.match(r.text, /Module address/);
    r = await run(p, ['theme', 'install', URL], { git: fakeGit({ ...GOOD, 'public/x.js': '1' }) });
    assert.equal(r.code, 1);
    assert.match(r.text, /public\/x\.js/);
  } finally { p.done(); }
});
