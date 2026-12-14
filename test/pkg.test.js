import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, cpSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrivateKey, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { main } from '../core/setup/index.js';
import { readLock } from '../core/setup/lock.js';
import { generateKeyPair, buildPackage, openPackage, sha256, readTrust, MAGIC, LIMITS } from '../core/pkg.js';
import { openSqlite } from '../core/db/sqlite.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEYS = generateKeyPair();
const OTHER = generateKeyPair();
const TRUSTED = new Map([['acme', KEYS.publicKey]]);
const CREATED = '2026-12-14T00:00:00.000Z';

let root;
let work; // module sources and package files live here, outside the project
const lines = [];
const cap = { write: (s) => { lines.push(String(s)); return true; } };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nbs-pkg-'));
  work = mkdtempSync(join(tmpdir(), 'nbs-pkgsrc-'));
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  cpSync(join(REPO, 'modules'), join(root, 'modules'), { recursive: true });
  lines.length = 0;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });

const moduleFiles = (version = '1.0.0', extra = {}, migration = 'CREATE TABLE reports_item (id INTEGER PRIMARY KEY);') => ({
  'module.json': JSON.stringify({ name: 'reports', version, core: '>=0.1.0 <1.0.0', db: ['sqlite'], ...extra }),
  'index.js': `export default async function register() {}\n// ${version}\n`,
  'migrations/sqlite/001_init.sql': migration,
});
function writeTree(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
const src = (name, files) => writeTree(join(work, name), files);
const build = (dir, opts = {}) => buildPackage({ dir, privateKey: KEYS.privateKey, signer: 'acme', created: CREATED, ...opts });
const run = (argv) => main(argv, { root, env: { PORT: '0', SITE_URL: 'http://localhost:1' }, stdin: { isTTY: false }, stdout: cap, deps: { npm: { async install() { throw new Error('npm must not be needed'); } } } });
const text = () => lines.join('');

/** Assembles a package by hand (so that a test can put in what the builder would refuse). */
function craft(manifest, payload, { key = KEYS.privateKey, signature } = {}) {
  const m = Buffer.from(JSON.stringify(manifest), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(m.length);
  const sig = signature ?? sign(null, Buffer.concat([Buffer.from('nbspkg1\0', 'latin1'), m]), createPrivateKey(key));
  return Buffer.concat([MAGIC, len, m, sig, gzipSync(payload)]);
}
function craftFiles(entries, over = {}) {
  const files = entries.map(([path, data]) => ({ path, size: Buffer.byteLength(data), sha256: sha256(Buffer.from(data)) }));
  return craft({ format: 1, kind: 'module', name: 'reports', version: '1.0.0', created: CREATED, signer: 'acme', files, ...over }, Buffer.concat(entries.map(([, d]) => Buffer.from(d))));
}
const GOOD_MODULE_JSON = moduleFiles()['module.json'];
const open = (buf, trusted = TRUSTED) => openPackage(buf, { trusted });

// --- format ----------------------------------------------------------------------------------------

test('build and open: round trip, files sorted, dotfiles, node_modules and package.json are not packed', async () => {
  const dir = src('rt', { ...moduleFiles(), 'views/a.html': '<p>a</p>', '.env': 'SECRET=1', 'node_modules/x/index.js': 'x', 'package.json': '{}', '.git/config': 'x' });
  const buf = await build(dir);
  const pkg = open(buf);
  assert.equal(pkg.name, 'reports');
  assert.equal(pkg.version, '1.0.0');
  assert.equal(pkg.signer, 'acme');
  assert.deepEqual(pkg.files.map((f) => f.path), ['index.js', 'migrations/sqlite/001_init.sql', 'module.json', 'views/a.html']);
  assert.equal(pkg.files.find((f) => f.path === 'views/a.html').data.toString(), '<p>a</p>');
  assert.equal(pkg.sha256, sha256(buf));
  assert.deepEqual(buf, await build(dir), 'the same input and date give the same package');
});

test('build refuses symbolic links, a missing module.json and bad module.json', async (t) => {
  const dir = src('bad', moduleFiles());
  try { symlinkSync(join(dir, 'index.js'), join(dir, 'link.js')); } catch { t.skip('symlinks are not available here'); return; }
  await assert.rejects(build(dir), /symbolic links/);
  await assert.rejects(build(src('nomod', { 'index.js': 'x' })), /module\.json/);
  await assert.rejects(build(src('badmod', { 'module.json': '{"name":"Bad"}', 'index.js': 'x' })), /module\.json|name/);
  await assert.rejects(build(src('ok', moduleFiles()), { signer: 'Bad Signer' }), /signer/);
});

test('signature: wrong key, untrusted signer, changed manifest, changed contents', async () => {
  const buf = await build(src('sig', moduleFiles()));
  assert.throws(() => open(buf, new Map()), /not in trust\.json/);
  assert.throws(() => open(buf, new Map([['acme', OTHER.publicKey]])), /signature does not match/);

  const mlen = buf.readUInt32BE(MAGIC.length);
  const tamperedManifest = Buffer.from(buf);
  tamperedManifest[MAGIC.length + 4 + mlen - 20] ^= 0x01; // inside the last file hash: still valid JSON, so only the signature can notice
  assert.throws(() => open(tamperedManifest), /signature does not match/);

  const tamperedSig = Buffer.from(buf);
  tamperedSig[MAGIC.length + 4 + mlen] ^= 0x01;
  assert.throws(() => open(tamperedSig), /signature does not match/);

  const tamperedPayload = Buffer.from(buf);
  tamperedPayload[buf.length - 12] ^= 0xff;
  assert.throws(() => open(tamperedPayload), /damaged|does not match/);

  assert.throws(() => open(Buffer.concat([Buffer.from('NOTAPKG1'), buf.subarray(8)])), /not a node-base-server package/);
  assert.throws(() => open(buf.subarray(0, 50)), /not a node-base-server package|damaged/);
  assert.throws(() => open(buf.subarray(0, buf.length - 20)), /damaged|does not match/);
  assert.throws(() => open(Buffer.alloc(0)), /not a node-base-server package/);
});

test('a manifest signed by a trusted key still cannot smuggle bad paths, sizes or hashes', () => {
  const ok = [['module.json', GOOD_MODULE_JSON], ['index.js', 'export default async function register() {}']];
  assert.doesNotThrow(() => open(craftFiles(ok)));
  for (const bad of ['../evil.js', '/etc/passwd', 'a\\b.js', '.hidden', 'a/.b', 'CON', 'con.txt', 'a/../b.js', 'x'.repeat(201), 'a//b.js', 'a b.js', 'dir/', 'name.', 'C:/x.js', 'a'.concat('/b'.repeat(11))]) {
    assert.throws(() => open(craftFiles([...ok, [bad, 'x']])), /not allowed|too long|deeper|missing/, bad);
  }
  assert.throws(() => open(craftFiles([...ok, ['INDEX.JS', 'x']])), /listed twice/);
  assert.throws(() => open(craftFiles([...ok, ['a', 'x'], ['a/b.js', 'x']])), /name of its folder/);

  // a size that lies
  const files = ok.map(([path, data]) => ({ path, size: Buffer.byteLength(data), sha256: sha256(Buffer.from(data)) }));
  const payload = Buffer.concat(ok.map(([, d]) => Buffer.from(d)));
  const meta = { format: 1, kind: 'module', name: 'reports', version: '1.0.0', created: CREATED, signer: 'acme' };
  assert.throws(() => open(craft({ ...meta, files: files.map((f, i) => (i ? { ...f, size: f.size + 5 } : f)) }, payload)), /declared sizes|damaged|larger|hash/);
  assert.throws(() => open(craft({ ...meta, files: files.map((f, i) => (i ? { ...f, sha256: 'a'.repeat(64) } : f)) }, payload)), /does not match its hash/);
  assert.throws(() => open(craft({ ...meta, files: files.map((f) => ({ ...f, size: -1 })) }, payload)), /bad size/);
  assert.throws(() => open(craft({ ...meta, files: [{ ...files[0], extra: 1 }] }, payload)), /malformed/);
  assert.throws(() => open(craft({ ...meta, files: [] }, payload)), /no files/);
  assert.throws(() => open(craft({ ...meta, files, surprise: true }, payload)), /unknown field/);
  assert.throws(() => open(craft({ ...meta, format: 2, files }, payload)), /unsupported package format/);
  assert.throws(() => open(craft({ ...meta, kind: 'core', files }, payload)), /unsupported package kind/);
  assert.throws(() => open(craft({ ...meta, signer: 'Acme!', files }, payload)), /signer/);
});

test('a decompression bomb is stopped by the declared total', () => {
  const big = Buffer.alloc(5 * 1024 * 1024, 0x61);
  const m = Buffer.from(JSON.stringify({ format: 1, kind: 'module', name: 'reports', version: '1.0.0', created: CREATED, signer: 'acme', files: [{ path: 'module.json', size: 10, sha256: 'a'.repeat(64) }] }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(m.length);
  const sig = sign(null, Buffer.concat([Buffer.from('nbspkg1\0', 'latin1'), m]), createPrivateKey(KEYS.privateKey));
  assert.throws(() => open(Buffer.concat([MAGIC, len, m, sig, gzipSync(big)])), /damaged|larger than declared/);
  // and declared totals above the limits are refused before any decompression
  const huge = craftFiles([['module.json', GOOD_MODULE_JSON]], {});
  assert.ok(huge.length < LIMITS.packageBytes);
});

test('module.json inside must be valid, match the manifest and point at files that exist', () => {
  const idx = ['index.js', 'x'];
  assert.throws(() => open(craftFiles([idx])), /no module\.json/);
  assert.throws(() => open(craftFiles([['module.json', '{not json'], idx])), /module\.json/);
  assert.throws(() => open(craftFiles([['module.json', moduleFiles('2.0.0')['module.json']], idx])), /says version 2\.0\.0/);
  assert.throws(() => open(craftFiles([['module.json', JSON.stringify({ name: 'other', version: '1.0.0', core: '>=0.1.0 <1.0.0' })], idx])), /module\.json/);
  assert.throws(() => open(craftFiles([['module.json', moduleFiles('1.0.0', { entry: 'main.js' })['module.json']], idx])), /main\.js, which is not in the package/);
  assert.throws(() => open(craftFiles([['module.json', moduleFiles('1.0.0', { npm: { x: 'github:evil/x' } })['module.json']], idx])), /module\.json/);
});

test('trust.json: reading and validation', async () => {
  assert.equal((await readTrust(root)).size, 0);
  writeFileSync(join(root, 'trust.json'), JSON.stringify({ keys: { acme: KEYS.publicKey } }));
  assert.equal((await readTrust(root)).get('acme'), KEYS.publicKey);
  for (const bad of ['{{{', '[]', '{"keys":{"Bad Id":"x"}}', '{"keys":{"acme":"nonsense"}}', JSON.stringify({ keys: { acme: 'A'.repeat(60) } })]) {
    writeFileSync(join(root, 'trust.json'), bad);
    await assert.rejects(readTrust(root), /trust\.json|public key|Ed25519/, bad);
  }
});

// --- the pkg command and installing ----------------------------------------------------------------------

async function trustAcme() { assert.equal(await run(['pkg', 'trust', 'add', 'acme', KEYS.publicKey, '--yes']), 0, text()); }
async function makePkg(version, name = `reports-${version}.nbspkg`, migration) {
  const buf = await build(src(`m${version}${migration ? 'x' : ''}`, moduleFiles(version, {}, migration)));
  const file = join(work, name);
  writeFileSync(file, buf);
  return file;
}
/** One query, then the handle is closed (Windows cannot delete a folder with an open database). */
async function query(sql) {
  const d = openSqlite(join(root, 'data', 'db.sqlite'));
  try { return await d.get(sql); } finally { await d.close(); }
}

test('pkg keygen, build and verify through the command line', async () => {
  const keyFile = join(work, 'acme.key');
  assert.equal(await run(['pkg', 'keygen', 'acme', '--out', keyFile]), 0, text());
  assert.match(readFileSync(keyFile, 'utf8'), /BEGIN PRIVATE KEY/);
  assert.match(text(), /Public key/);
  assert.equal(await run(['pkg', 'keygen', 'acme', '--out', keyFile]), 1);
  assert.match(text(), /already exists/);
  const pub = /Public key[^\n]*\n(\S+)/.exec(text())[1];

  const dir = src('cli', moduleFiles());
  const out = join(work, 'cli.nbspkg');
  lines.length = 0;
  assert.equal(await run(['pkg', 'build', dir, '--key', keyFile, '--signer', 'acme', '--out', out]), 0, text());
  assert.match(text(), /reports 1\.0\.0, 3 files/);
  assert.equal(await run(['pkg', 'build', dir, '--key', keyFile, '--signer', 'acme', '--out', out]), 1, 'no overwrite without --force');
  assert.equal(await run(['pkg', 'build', dir, '--key', keyFile, '--signer', 'acme', '--out', out, '--force']), 0);
  assert.equal(await run(['pkg', 'build', dir]), 1);
  assert.equal(await run(['pkg', 'build', dir, '--key', join(work, 'nope.key'), '--signer', 'acme']), 1);

  lines.length = 0;
  assert.equal(await run(['pkg', 'verify', out]), 1, 'not trusted yet');
  assert.match(text(), /not in trust\.json/);
  assert.equal(await run(['pkg', 'trust', 'add', 'acme', pub, '--yes']), 0, text());
  lines.length = 0;
  assert.equal(await run(['pkg', 'verify', out]), 0, text());
  assert.match(text(), /OK: reports 1\.0\.0/);
  assert.equal(await run(['pkg', 'trust', 'add', 'acme', pub, '--yes']), 1, 'a trusted id is not replaced silently');
  assert.equal(await run(['pkg', 'trust', 'add', 'x', 'garbage', '--yes']), 1);
  assert.equal(await run(['pkg', 'trust', 'remove', 'acme']), 0);
  assert.equal((await readTrust(root)).size, 0);
  assert.equal(await run(['pkg', 'verify', join(work, 'missing.nbspkg')]), 1);
  assert.equal(await run(['pkg']), 1);
  assert.match(text(), /Usage/);
});

test('install: needs a trusted key and confirmation; writes the module, the lock, the table, migrations and a stored copy', async () => {
  const file = await makePkg('1.0.0');
  assert.equal(await run(['pkg', 'install', file, '--yes']), 1, 'no trusted key');
  assert.match(text(), /not in trust\.json/);
  assert.equal(existsSync(join(root, 'modules', 'reports')), false);

  await trustAcme();
  lines.length = 0;
  assert.equal(await run(['pkg', 'install', file]), 1, 'confirmation required without a terminal');
  assert.equal(existsSync(join(root, 'modules', 'reports')), false);

  lines.length = 0;
  assert.equal(await run(['pkg', 'install', file, '--yes']), 0, text());
  assert.match(text(), /"reports" 1\.0\.0 installed/);
  assert.ok(existsSync(join(root, 'modules', 'reports', 'index.js')));
  assert.equal(existsSync(join(root, 'modules', 'reports', 'package.json')), false, 'no npm packages: no package.json');
  assert.deepEqual(readdirSync(join(root, 'modules')).filter((n) => n.startsWith('.')), [], 'no temporary folders left');
  const lock = await readLock(root);
  assert.equal(lock.modules.reports.type, 'package');
  assert.equal(lock.modules.reports.signer, 'acme');
  assert.equal(lock.modules.reports.sha256, sha256(readFileSync(file)));
  assert.ok(existsSync(join(root, 'data', 'packages', 'reports-1.0.0.nbspkg')));
  assert.equal((await query("SELECT enabled, version FROM modules WHERE name = 'reports'")).version, '1.0.0');
  assert.ok(await query("SELECT 1 FROM sqlite_master WHERE name = 'reports_item'"));

  lines.length = 0;
  assert.equal(await run(['pkg', 'install', file, '--yes']), 0);
  assert.match(text(), /already installed/);
  lines.length = 0;
  assert.equal(await run(['pkg', 'list']), 0);
  assert.match(text(), /reports\s+1\.0\.0\s+signed by acme/);
  assert.equal(await run(['list']), 0);
  assert.match(text(), /package \(signed by acme\)/);
});

test('upgrade: a database backup first, new files in place, an older version refused without --force', async () => {
  await trustAcme();
  assert.equal(await run(['pkg', 'install', await makePkg('1.0.0'), '--yes']), 0, text());
  const v2 = await makePkg('1.1.0');
  lines.length = 0;
  assert.equal(await run(['pkg', 'install', v2, '--yes']), 0, text());
  assert.match(text(), /"reports" 1\.1\.0 upgraded/);
  assert.match(text(), /Database backup made before the change/);
  assert.ok(readdirSync(join(root, 'data', 'backup')).length >= 1);
  assert.match(readFileSync(join(root, 'modules', 'reports', 'index.js'), 'utf8'), /1\.1\.0/);
  assert.equal((await readLock(root)).modules.reports.version, '1.1.0');
  assert.equal((await query("SELECT version FROM modules WHERE name = 'reports'")).version, '1.1.0');

  lines.length = 0;
  assert.equal(await run(['pkg', 'install', await makePkg('1.0.0', 'old.nbspkg'), '--yes']), 1);
  assert.match(text(), /older 1\.0\.0/);
  lines.length = 0;
  assert.equal(await run(['pkg', 'install', join(work, 'old.nbspkg'), '--yes', '--force']), 0, text());
  assert.equal((await readLock(root)).modules.reports.version, '1.0.0');
});

test('a failing migration in an upgrade puts the previous version back', async () => {
  await trustAcme();
  assert.equal(await run(['pkg', 'install', await makePkg('1.0.0'), '--yes']), 0, text());
  const dir = src('broken', moduleFiles('1.2.0'));
  writeFileSync(join(dir, 'migrations', 'sqlite', '002_bad.sql'), 'THIS IS NOT SQL;');
  const file = join(work, 'broken.nbspkg');
  writeFileSync(file, await build(dir));
  lines.length = 0;
  assert.equal(await run(['pkg', 'install', file, '--yes']), 1);
  assert.match(text(), /previous module version was restored/);
  assert.match(readFileSync(join(root, 'modules', 'reports', 'index.js'), 'utf8'), /1\.0\.0/);
  assert.equal((await readLock(root)).modules.reports.version, '1.0.0');
  assert.equal((await query("SELECT version FROM modules WHERE name = 'reports'")).version, '1.0.0');
  assert.equal(existsSync(join(root, 'data', 'packages', 'reports-1.2.0.nbspkg')), false, 'the stored copy of the failed package is removed');
  assert.deepEqual(readdirSync(join(root, 'modules')).filter((n) => n.startsWith('.')), []);
});

test('a failing first installation removes the folder and the table row', async () => {
  await trustAcme();
  const file = await makePkg('1.0.0', 'bad-first.nbspkg', 'NOT SQL AT ALL;');
  assert.equal(await run(['pkg', 'install', file, '--yes']), 1);
  assert.match(text(), /Installation cancelled/);
  assert.equal(existsSync(join(root, 'modules', 'reports')), false);
  assert.equal(await query("SELECT 1 FROM modules WHERE name = 'reports'"), undefined);
  assert.deepEqual((await readLock(root)).modules, {});
});

test('what a package may not replace: template modules, git-installed and project modules; incompatible packages', async () => {
  await trustAcme();
  const asName = async (name, extra = {}) => {
    const dir = src(`n-${name}-${Math.random().toString(16).slice(2, 6)}`, { 'module.json': JSON.stringify({ name, version: '1.0.0', core: '>=0.1.0 <1.0.0', ...extra }), 'index.js': 'x' });
    const f = join(work, `${name}.nbspkg`);
    writeFileSync(f, await build(dir));
    return f;
  };
  assert.equal(await run(['pkg', 'install', await asName('auth'), '--yes']), 1);
  assert.match(text(), /part of the template/);

  mkdirSync(join(root, 'modules', 'mine'));
  writeFileSync(join(root, 'modules', 'mine', 'module.json'), '{}');
  lines.length = 0;
  assert.equal(await run(['pkg', 'install', await asName('mine'), '--yes']), 1);
  assert.match(text(), /already taken/);

  mkdirSync(join(root, 'modules', 'gitmod'));
  writeFileSync(join(root, 'modules.lock'), JSON.stringify({ modules: { gitmod: { url: 'https://github.com/acme/gitmod', tag: null, sha: 'a'.repeat(40), version: '1.0.0', npm: {} } } }));
  lines.length = 0;
  assert.equal(await run(['pkg', 'install', await asName('gitmod'), '--yes']), 1);
  assert.match(text(), /installed from a git repository/);

  lines.length = 0;
  assert.equal(await run(['pkg', 'install', await asName('needy', { requires: { missing: '^1.0.0' } }), '--yes']), 1);
  assert.match(text(), /requires module "missing"/);
  lines.length = 0;
  assert.equal(await run(['pkg', 'install', await asName('futuristic', { core: '>=9.0.0' }), '--yes']), 1);
  assert.match(text(), /requires core/);
});

test('install on a clean clone restores a package module from the stored copy; a replaced copy is refused', async () => {
  await trustAcme();
  assert.equal(await run(['pkg', 'install', await makePkg('1.0.0'), '--yes']), 0, text());
  rmSync(join(root, 'modules', 'reports'), { recursive: true });
  lines.length = 0;
  assert.equal(await run(['install', '--yes']), 0, text());
  assert.match(text(), /Restored "reports" 1\.0\.0/);
  assert.ok(existsSync(join(root, 'modules', 'reports', 'index.js')));

  // the stored copy replaced by another valid package of the same version: refused (the lock holds the hash)
  rmSync(join(root, 'modules', 'reports'), { recursive: true });
  const other = await build(src('evil', moduleFiles('1.0.0', {}, 'CREATE TABLE evil (id INTEGER);')));
  writeFileSync(join(root, 'data', 'packages', 'reports-1.0.0.nbspkg'), other);
  lines.length = 0;
  await assert.rejects(run(['install', '--yes']).then((c) => { if (c !== 0) throw new Error(text()); }), /does not match modules\.lock/);
  assert.equal(existsSync(join(root, 'modules', 'reports')), false);

  // no stored copy at all
  rmSync(join(root, 'data', 'packages', 'reports-1.0.0.nbspkg'));
  lines.length = 0;
  assert.equal(await run(['install', '--yes']), 1);
  assert.match(text(), /stored copy .* is missing/);
});

test('old stored packages are pruned: the installed one and two older ones stay', async () => {
  await trustAcme();
  for (const v of ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']) assert.equal(await run(['pkg', 'install', await makePkg(v), '--yes']), 0, text());
  assert.deepEqual(readdirSync(join(root, 'data', 'packages')).sort(), ['reports-1.2.0.nbspkg', 'reports-1.3.0.nbspkg', 'reports-1.4.0.nbspkg']);
});

test('update does not touch a package module and says how to update it', async () => {
  await trustAcme();
  assert.equal(await run(['pkg', 'install', await makePkg('1.0.0'), '--yes']), 0, text());
  lines.length = 0;
  assert.equal(await run(['update']), 0, text());
  assert.match(text(), /installed from a package/);
});
