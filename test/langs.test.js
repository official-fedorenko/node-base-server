import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  validatePack, readPackDir, installedCodes, listInstalled, listBundled, installBundled, installFromGithub, restoreFromLock,
  removePack, readLangLock, LangPackError,
} from '../core/langs.js';
import { loadConfig } from '../config.js';
import { loadI18n } from '../core/i18n.js';
import { main } from '../core/setup/index.js';

const PACK = { code: 'xx', title: 'Test language', version: '1.0.0' };
const MSG = { 'auth.login.title': 'Login xx', 'admin.nav.users': 'Users xx' };

function project() {
  const root = mkdtempSync(join(tmpdir(), 'nbs-langs-'));
  const config = { root, dirs: { langs: join(root, 'data', 'langs'), packs: join(root, 'packs'), i18n: join(root, 'i18n') } };
  return { root, config, done: () => rmSync(root, { recursive: true, force: true }) };
}
function writePackDir(dir, pack = PACK, messages = MSG) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pack.json'), JSON.stringify(pack));
  writeFileSync(join(dir, 'messages.json'), JSON.stringify(messages));
}
/** A fake git: "clones" a prepared folder. */
function fakeGit(files, { tags = [{ name: 'v1.2.0', sha: 'a'.repeat(40) }, { name: 'v1.10.0', sha: 'b'.repeat(40) }] } = {}) {
  const calls = [];
  return {
    calls,
    lsRemoteTags: async (url) => { calls.push(['tags', url]); return tags; },
    clone: async (url, ref, dir) => { calls.push(['clone', url, ref]); writePackDir(dir, files.pack, files.messages); return 'c'.repeat(40); },
    fetchSha: async (url, sha, dir) => { calls.push(['fetch', url, sha]); writePackDir(dir, files.pack, files.messages); return sha; },
  };
}

test('validatePack: accepts a good pack and rebuilds it from known fields only', () => {
  const { meta, messages } = validatePack({ ...PACK, evil: 'x', core: '>=0.1.0 <1.0.0' }, { ...MSG, 'a.b-c_d': 'x' }, { coreVersion: '0.1.0' });
  assert.deepEqual(meta, PACK);
  assert.equal(messages['auth.login.title'], 'Login xx');
  assert.equal(Object.getPrototypeOf(messages), null);
});

test('validatePack: rejects bad codes, titles, versions, ranges and dictionaries', () => {
  const bad = (pack, messages, re, opts) => assert.throws(() => validatePack(pack, messages, opts), (e) => e instanceof LangPackError && re.test(e.message));
  bad({ ...PACK, code: 'en' }, MSG, /built in/);
  bad({ ...PACK, code: 'api' }, MSG, /reserved/);
  bad({ ...PACK, code: '../x' }, MSG, /code/);
  bad({ ...PACK, code: 'XX' }, MSG, /code/);
  bad({ ...PACK, code: 'yy' }, MSG, /not "xx"/, { expectCode: 'xx' });
  bad({ ...PACK, title: '' }, MSG, /title/);
  bad({ ...PACK, title: '<b>x</b>' }, MSG, /title/);
  bad({ ...PACK, title: 'a'.repeat(61) }, MSG, /title/);
  bad({ ...PACK, version: 'one' }, MSG, /version/);
  bad({ ...PACK, core: '>=2.0.0' }, MSG, /needs core/, { coreVersion: '0.1.0' });
  bad({ ...PACK, core: 'nonsense' }, MSG, /core/, { coreVersion: '0.1.0' });
  bad(null, MSG, /pack\.json/);
  bad(PACK, [], /object/);
  bad(PACK, { 'bad key': 'x' }, /invalid key/);
  bad(PACK, { '': 'x' }, /invalid key/);
  bad(PACK, { k: 5 }, /must be a string/);
  bad(PACK, { k: 'x'.repeat(2001) }, /longer than/);
  bad(PACK, { k: 'a\u0000b' }, /control/);
  bad(PACK, { k: 'click <script>alert(1)</script>' }, /markup/);
  bad(PACK, { k: '<img src=x onerror=alert(1)>' }, /markup/);
  bad(PACK, { k: 'a <!-- b' }, /markup/);
  assert.doesNotThrow(() => validatePack(PACK, { k: 'a < b and c > d, 3 <4', 'm.x': 'two\nlines\ttab' }));
  const many = {};
  for (let i = 0; i < 20_001; i++) many[`k${i}`] = 'x';
  bad(PACK, many, /more than/);
});

test('readPackDir: missing files, invalid JSON, a directory instead of a file', async () => {
  const p = project();
  try {
    await assert.rejects(readPackDir(join(p.root, 'nope')), /pack\.json is missing/);
    mkdirSync(join(p.root, 'a'));
    writeFileSync(join(p.root, 'a', 'pack.json'), '{ not json');
    await assert.rejects(readPackDir(join(p.root, 'a')), /invalid JSON/);
    mkdirSync(join(p.root, 'b', 'pack.json'), { recursive: true });
    await assert.rejects(readPackDir(join(p.root, 'b')), /regular file/);
    writePackDir(join(p.root, 'c'));
    writeFileSync(join(p.root, 'c', 'messages.json'), '﻿' + JSON.stringify(MSG)); // a BOM is tolerated
    assert.equal((await readPackDir(join(p.root, 'c'))).meta.code, 'xx');
    writeFileSync(join(p.root, 'c', 'messages.json'), JSON.stringify({ k: 'x'.repeat(3 * 1024 * 1024) }));
    await assert.rejects(readPackDir(join(p.root, 'c')), /larger than 2 MB/);
  } finally { p.done(); }
});

test('installBundled: installs, lists, locks, replaces atomically; bad codes and missing packs are refused', async () => {
  const p = project();
  try {
    writePackDir(join(p.config.dirs.packs, 'xx'));
    assert.deepEqual((await listBundled(p.config)).map((b) => b.code), ['xx']);
    const meta = await installBundled(p.config, 'xx');
    assert.equal(meta.title, 'Test language');
    assert.deepEqual(installedCodes(p.config.dirs.langs), ['xx']);
    const [info] = await listInstalled(p.config);
    assert.deepEqual({ code: info.code, source: info.source }, { code: 'xx', source: { type: 'bundled' } });
    assert.deepEqual((await readLangLock(p.root)).languages, { xx: { type: 'bundled' } });
    assert.equal(JSON.parse(readFileSync(join(p.config.dirs.langs, 'xx', 'messages.json'), 'utf8'))['auth.login.title'], 'Login xx');

    // A second install replaces the first one and leaves no temporary folders.
    writePackDir(join(p.config.dirs.packs, 'xx'), { ...PACK, version: '1.1.0' }, { ...MSG, 'auth.login.title': 'New' });
    await installBundled(p.config, 'xx');
    assert.equal((await listInstalled(p.config))[0].version, '1.1.0');
    assert.deepEqual(readdirSync(p.config.dirs.langs), ['xx']);

    await assert.rejects(installBundled(p.config, '../etc'), /invalid language code/);
    await assert.rejects(installBundled(p.config, 'zz'), /no bundled pack for "zz"/);
    writePackDir(join(p.config.dirs.packs, 'yy'), { ...PACK, code: 'zz' });
    await assert.rejects(installBundled(p.config, 'yy'), /not "yy"/); // the folder name must match the code in pack.json
    assert.deepEqual(installedCodes(p.config.dirs.langs), ['xx']);
  } finally { p.done(); }
});

test('installFromGithub: tag choice, validation, source recorded, only the two JSON files are copied', async () => {
  const p = project();
  try {
    const git = fakeGit({ pack: PACK, messages: MSG });
    const res = await installFromGithub(p.config, 'https://github.com/someone/lang-xx', { deps: { git } });
    assert.deepEqual(git.calls.map((c) => c[0]), ['tags', 'clone']);
    assert.equal(git.calls[1][2], 'v1.10.0', 'the newest tag by version, not by text');
    assert.deepEqual(res.source, { type: 'github', url: 'https://github.com/someone/lang-xx', tag: 'v1.10.0', sha: 'c'.repeat(40) });
    assert.deepEqual(readdirSync(join(p.config.dirs.langs, 'xx')).sort(), ['messages.json', 'pack.json']);
    assert.deepEqual((await readLangLock(p.root)).languages.xx, res.source);

    const pinned = fakeGit({ pack: PACK, messages: MSG });
    await installFromGithub(p.config, 'https://github.com/someone/lang-xx@v1.2.0', { deps: { git: pinned } });
    assert.deepEqual(pinned.calls.map((c) => c[0]), ['clone']);
    assert.equal(pinned.calls[0][2], 'v1.2.0');

    const noTags = fakeGit({ pack: PACK, messages: MSG }, { tags: [] });
    await installFromGithub(p.config, 'https://github.com/someone/lang-xx', { deps: { git: noTags } });
    assert.equal(noTags.calls[1][2], null, 'no tags: the main branch');
    assert.ok(!readdirSync(p.config.dirs.langs).some((n) => n.startsWith('.')), 'no temporary folders left');
  } finally { p.done(); }
});

test('installFromGithub: refuses other addresses, bad packs and keeps the installed version when the new one is bad', async () => {
  const p = project();
  try {
    const good = fakeGit({ pack: PACK, messages: MSG });
    for (const url of ['http://github.com/a/b', 'git@github.com:a/b.git', 'file:///etc', 'https://evil.example/a/b', 'https://github.com/a/b/c', '--upload-pack=x', 'https://github.com/../b']) {
      await assert.rejects(installFromGithub(p.config, url, { deps: { git: good } }), /Module address/, url);
    }
    assert.equal(good.calls.length, 0, 'git is never reached for a bad address');
    await installFromGithub(p.config, 'https://github.com/a/b', { deps: { git: good } });
    const evil = fakeGit({ pack: PACK, messages: { 'auth.login.title': '<script>x</script>' } });
    await assert.rejects(installFromGithub(p.config, 'https://github.com/a/b@v9.9.9', { deps: { git: evil } }), /markup/);
    assert.equal(JSON.parse(readFileSync(join(p.config.dirs.langs, 'xx', 'messages.json'), 'utf8'))['auth.login.title'], 'Login xx', 'the installed pack is untouched');
    const english = fakeGit({ pack: { ...PACK, code: 'en' }, messages: MSG });
    await assert.rejects(installFromGithub(p.config, 'https://github.com/a/b@v1.0.0', { deps: { git: english } }), /built in/);
    const incompatible = fakeGit({ pack: { ...PACK, core: '>=5.0.0' }, messages: MSG });
    await assert.rejects(installFromGithub(p.config, 'https://github.com/a/b@v1.0.0', { coreVersion: '0.1.0', deps: { git: incompatible } }), /needs core/);
    const broken = { ...good, clone: async () => { throw new Error('git clone: exit code 128'); } };
    await assert.rejects(installFromGithub(p.config, 'https://github.com/a/b@v1.0.0', { deps: { git: broken } }), /exit code 128/);
    assert.ok(!readdirSync(p.config.dirs.langs).some((n) => n.startsWith('.')), 'temporary folders are cleaned after failures');
  } finally { p.done(); }
});

test('removePack and restoreFromLock: a clean clone gets its languages back', async () => {
  const p = project();
  try {
    writePackDir(join(p.config.dirs.packs, 'xx'));
    const git = fakeGit({ pack: { ...PACK, code: 'yy' }, messages: MSG });
    await installBundled(p.config, 'xx');
    await installFromGithub(p.config, 'https://github.com/a/lang-yy@v1.0.0', { deps: { git } });
    assert.deepEqual(installedCodes(p.config.dirs.langs), ['xx', 'yy']);

    rmSync(p.config.dirs.langs, { recursive: true }); // a clean clone: langs.lock is there, data/ is not
    const git2 = fakeGit({ pack: { ...PACK, code: 'yy' }, messages: MSG });
    assert.deepEqual((await restoreFromLock(p.config, { deps: { git: git2 } })).sort(), ['xx', 'yy']);
    assert.deepEqual(git2.calls.map((c) => c[0]), ['fetch'], 'the exact locked commit is fetched');
    assert.equal(git2.calls[0][2], 'c'.repeat(40));
    assert.deepEqual(await restoreFromLock(p.config, { deps: { git: git2 } }), [], 'nothing to do the second time');

    await removePack(p.config, 'yy');
    assert.deepEqual(installedCodes(p.config.dirs.langs), ['xx']);
    assert.deepEqual(Object.keys((await readLangLock(p.root)).languages), ['xx']);
    await assert.rejects(removePack(p.config, 'yy'), /not installed/);
    await assert.rejects(removePack(p.config, 'en'), /invalid language code/);
    await assert.rejects(removePack(p.config, '../xx'), /invalid language code/);
  } finally { p.done(); }
});

test('the lock file is validated', async () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'langs.lock'), JSON.stringify({ languages: { xx: { type: 'github', url: 'https://evil.example/x', sha: 'a'.repeat(40) } } }));
    await assert.rejects(readLangLock(p.root), /invalid entry|Module address/);
    writeFileSync(join(p.root, 'langs.lock'), JSON.stringify({ languages: { xx: { type: 'github', url: 'https://github.com/a/b', sha: 'short' } } }));
    await assert.rejects(readLangLock(p.root), /invalid entry/);
    writeFileSync(join(p.root, 'langs.lock'), 'nope');
    await assert.rejects(readLangLock(p.root), /invalid JSON/);
  } finally { p.done(); }
});

test('config: installed packs are active in addition to LANGS; the default language stays; broken folders are ignored', () => {
  const p = project();
  try {
    writePackDir(join(p.root, 'data', 'langs', 'xx'));
    mkdirSync(join(p.root, 'data', 'langs', 'broken')); // no messages.json
    mkdirSync(join(p.root, 'data', 'langs', '.tmp-abc'));
    writePackDir(join(p.root, 'data', 'langs', 'ru'));
    const cfg = loadConfig({ root: p.root, file: 'none', env: { LANGS: 'en,ru', DEFAULT_LANG: 'en' } });
    assert.deepEqual(cfg.langs, ['en', 'ru', 'xx']);
    assert.equal(cfg.defaultLang, 'en');
    assert.equal(cfg.multiLang, true);
    assert.equal(loadConfig({ root: p.root, file: 'none', env: {} }).langs.join(), 'en,ru,xx', 'with the default LANGS=en');
    assert.equal(cfg.dirs.langs, join(p.root, 'data', 'langs'));
  } finally { p.done(); }
});

test('i18n: a pack dictionary is loaded for its language; a bad pack is skipped with a log line, not fatal', async () => {
  const p = project();
  try {
    mkdirSync(join(p.root, 'i18n'));
    writeFileSync(join(p.root, 'i18n', 'en.json'), JSON.stringify({ hello: 'Hello', only_en: 'only' }));
    writePackDir(join(p.root, 'data', 'langs', 'xx'), PACK, { hello: 'Hello xx' });
    mkdirSync(join(p.root, 'data', 'langs', 'yy'));
    writeFileSync(join(p.root, 'data', 'langs', 'yy', 'messages.json'), '{ broken');
    const lines = [];
    const log = { warn: (m) => lines.push(m), error: (m) => lines.push(m) };
    const i = await loadI18n({ langs: ['en', 'xx', 'yy'], defaultLang: 'en', dir: join(p.root, 'i18n'), log, packsDir: join(p.root, 'data', 'langs') });
    assert.equal(i.t('xx', 'hello'), 'Hello xx');
    assert.equal(i.t('xx', 'only_en'), 'only', 'a missing key falls back to the default language');
    assert.equal(i.t('yy', 'hello'), 'Hello');
    assert.ok(lines.some((l) => /language pack yy skipped/.test(l)));
  } finally { p.done(); }
});

// --- setup.js lang ---------------------------------------------------------------------------------
function capture() {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (c) => { text += c; });
  return { stream, get text() { return text; } };
}
async function setupProject() {
  const p = project();
  writeFileSync(join(p.root, 'package.json'), JSON.stringify({ name: 'x', version: '0.1.0' }));
  writePackDir(join(p.config.dirs.packs, 'xx'));
  const o = capture();
  assert.equal(await main(['--yes'], { root: p.root, env: {}, stdin: new PassThrough(), stdout: o.stream }), 0, o.text);
  return p;
}
const run = async (p, args, deps) => {
  const o = capture();
  const code = await main(args, { root: p.root, env: {}, stdin: new PassThrough(), stdout: o.stream, deps });
  return { code, text: o.text };
};

test('setup.js lang: list, install a shipped pack, install from GitHub, remove, usage errors', async () => {
  const p = await setupProject();
  try {
    let r = await run(p, ['lang', 'list']);
    assert.equal(r.code, 0);
    assert.match(r.text, /Active languages: en/);
    assert.match(r.text, /not installed: xx \(Test language\)/);

    r = await run(p, ['lang', 'install', 'xx']);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /"xx" \(Test language\) 1\.0\.0 installed/);
    assert.deepEqual(installedCodes(join(p.root, 'data', 'langs')), ['xx']);

    const git = fakeGit({ pack: { ...PACK, code: 'yy', title: 'From GitHub' }, messages: MSG });
    r = await run(p, ['lang', 'install', 'https://github.com/a/lang-yy'], { git });
    assert.equal(r.code, 0, r.text);
    r = await run(p, ['lang', 'list']);
    assert.match(r.text, /yy {2}From GitHub {2}1\.0\.0 {2}https:\/\/github\.com\/a\/lang-yy@v1\.10\.0/);

    r = await run(p, ['lang', 'remove', 'yy']);
    assert.equal(r.code, 0);
    assert.deepEqual(installedCodes(join(p.root, 'data', 'langs')), ['xx']);

    for (const args of [['lang'], ['lang', 'install'], ['lang', 'bogus'], ['lang', 'remove']]) {
      r = await run(p, args);
      assert.equal(r.code, 1);
      assert.match(r.text, /Usage: node setup\.js lang/);
    }
    r = await run(p, ['lang', 'install', 'zz']);
    assert.equal(r.code, 1);
    assert.match(r.text, /no bundled pack for "zz"/);
    r = await run(p, ['lang', 'install', 'https://example.com/x/y']);
    assert.equal(r.code, 1);
    assert.match(r.text, /Module address/);
  } finally { p.done(); }
});

test('setup.js wizard installs a shipped pack for a language listed in LANGS; install restores languages from langs.lock', async () => {
  const p = project();
  try {
    writeFileSync(join(p.root, 'package.json'), JSON.stringify({ name: 'x', version: '0.1.0' }));
    writePackDir(join(p.config.dirs.packs, 'xx'));
    let r = await run(p, ['--yes', '--langs=en,xx']);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Language pack "xx" \(Test language\) installed/);
    assert.deepEqual(installedCodes(join(p.root, 'data', 'langs')), ['xx']);
    assert.match(r.text, /Done/);

    rmSync(join(p.root, 'data', 'langs'), { recursive: true });
    r = await run(p, ['install', '--yes']);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Language packs installed from langs\.lock: xx/);
    assert.deepEqual(installedCodes(join(p.root, 'data', 'langs')), ['xx']);
  } finally { p.done(); }
});

test('codes that would shadow served paths are refused (reserved list and names in public/)', async () => {
  const p = project();
  try {
    for (const code of ['css', 'js', 'ws', 'img', 'api']) assert.throws(() => validatePack({ ...PACK, code }, MSG), /reserved/, code);
    p.config.dirs.public = join(p.root, 'public');
    mkdirSync(join(p.root, 'public', 'zz'), { recursive: true });
    writePackDir(join(p.config.dirs.packs, 'zz'), { ...PACK, code: 'zz' });
    await assert.rejects(installBundled(p.config, 'zz'), /public\//);
    writePackDir(join(p.root, 'data', 'langs', 'zz'), { ...PACK, code: 'zz' });
    assert.deepEqual(installedCodes(join(p.root, 'data', 'langs'), join(p.root, 'public')), []);
  } finally { p.done(); }
});

test('validatePack rejects zero-width and bidi characters; a lock with a bad tag is refused; i18n falls back to English', async () => {
  assert.throws(() => validatePack(PACK, { k: 'De‮lete' }), /control/);
  assert.throws(() => validatePack(PACK, { k: 'a​b' }), /control/);
  const p = project();
  try {
    writeFileSync(join(p.root, 'langs.lock'), JSON.stringify({ languages: { xx: { type: 'github', url: 'https://github.com/a/b', tag: { x: 1 }, sha: 'a'.repeat(40) } } }));
    await assert.rejects(readLangLock(p.root), /invalid tag/);
    mkdirSync(join(p.root, 'i18n'));
    writeFileSync(join(p.root, 'i18n', 'en.json'), JSON.stringify({ hello: 'Hello' }));
    writePackDir(join(p.root, 'data', 'langs', 'xx'), PACK, { other: 'x' });
    const i = await loadI18n({ langs: ['en', 'xx'], defaultLang: 'xx', dir: join(p.root, 'i18n'), log: { warn() {}, error() {} }, packsDir: join(p.root, 'data', 'langs') });
    assert.equal(i.t('xx', 'hello'), 'Hello');
  } finally { p.done(); }
});
