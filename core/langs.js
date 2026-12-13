// Language packs: extra interface languages installed without touching the code.
// A pack is data only: pack.json (code, title, version) and messages.json (a flat "key": "text" dictionary).
// Installed packs live in data/langs/<code>/; packs shipped with the template live in packs/<code>/.
// The active languages are LANGS from .env plus every installed pack (the config adds them at start-up).
// Nothing from a pack is ever executed: only these two JSON files are read, validated and re-written by us.
import { readFile, writeFile, mkdir, rename, rm, readdir, lstat } from 'node:fs/promises';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { satisfies, latestTag } from './semver.js';
import { parseSource } from './setup/lock.js';
import { git as realGit } from './setup/git.js';

export const LANG_LOCK_FILE = 'langs.lock';
const CODE_RE = /^[a-z]{2,3}$/;
const KEY_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,30})?$/;
const BUILTIN = new Set(['en']); // English is built into every module
// Codes that would shadow a path the site serves: a language code is the first segment of page URLs (see core/lang.js),
// so a pack named "css" would turn /css/site.css into a page path. Names found in public/ are refused too (installers, installedCodes).
export const RESERVED_CODES = new Set(['api', 'css', 'js', 'img', 'ws', 'fonts']);
const RESERVED = RESERVED_CODES;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_KEYS = 20_000;
const MAX_VALUE = 2000;
const MAX_TITLE = 60;
const MARKUP_RE = /<[A-Za-z/!?]/; // an HTML tag, comment or declaration; translations are plain text (the template escapes them)
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/; // control, zero-width and bidi-override characters (text spoofing)
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export class LangPackError extends Error {
  constructor(message) { super(message); this.name = 'LangPackError'; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Validates the contents of a pack and returns { meta, messages } rebuilt from scratch (unknown fields are dropped).
 * packRaw and messagesRaw are parsed JSON values. coreVersion (optional) is checked against pack.json "core".
 */
export function validatePack(packRaw, messagesRaw, { coreVersion, expectCode } = {}) {
  if (!isObject(packRaw)) throw new LangPackError('pack.json: an object was expected');
  const { code, title, version, core } = packRaw;
  if (typeof code !== 'string' || !CODE_RE.test(code)) throw new LangPackError('pack.json: "code" must be a language code of 2-3 lower-case Latin letters');
  if (BUILTIN.has(code)) throw new LangPackError(`pack.json: "${code}" is built in and cannot be installed as a pack`);
  if (RESERVED.has(code)) throw new LangPackError(`pack.json: the code "${code}" is reserved`);
  if (expectCode !== undefined && code !== expectCode) throw new LangPackError(`pack.json: the pack is for "${code}", not "${expectCode}"`);
  if (typeof title !== 'string' || !title.trim() || title.length > MAX_TITLE || CONTROL_RE.test(title) || MARKUP_RE.test(title)) {
    throw new LangPackError(`pack.json: "title" must be a plain text of 1-${MAX_TITLE} characters`);
  }
  if (typeof version !== 'string' || !VERSION_RE.test(version)) throw new LangPackError('pack.json: "version" must look like 1.2.3');
  if (core !== undefined) {
    if (typeof core !== 'string' || core.length > 64) throw new LangPackError('pack.json: "core" must be a version range string');
    let ok;
    try { ok = coreVersion === undefined ? true : satisfies(coreVersion, core); } catch { throw new LangPackError('pack.json: "core" is not a valid version range'); }
    if (!ok) throw new LangPackError(`the pack needs core ${core}, this is ${coreVersion}`);
  }
  if (!isObject(messagesRaw)) throw new LangPackError('messages.json: a "key": "text" object was expected');
  const entries = Object.entries(messagesRaw);
  if (entries.length > MAX_KEYS) throw new LangPackError(`messages.json: more than ${MAX_KEYS} keys`);
  const messages = Object.create(null);
  for (const [key, value] of entries) {
    if (!KEY_RE.test(key) || key.length > 120) throw new LangPackError(`messages.json: invalid key "${key.slice(0, 60)}"`);
    if (typeof value !== 'string') throw new LangPackError(`messages.json: the value of "${key}" must be a string`);
    if (value.length > MAX_VALUE) throw new LangPackError(`messages.json: the value of "${key}" is longer than ${MAX_VALUE} characters`);
    if (CONTROL_RE.test(value)) throw new LangPackError(`messages.json: the value of "${key}" contains control characters`);
    if (MARKUP_RE.test(value)) throw new LangPackError(`messages.json: the value of "${key}" contains markup (translations are plain text)`);
    messages[key] = value;
  }
  return { meta: { code, title: title.trim(), version }, messages };
}

async function readJsonFile(file, label) {
  let st;
  try { st = await lstat(file); } catch (e) { throw new LangPackError(e.code === 'ENOENT' ? `${label} is missing` : `${label}: ${e.message}`); }
  if (!st.isFile()) throw new LangPackError(`${label} must be a regular file`);
  if (st.size > MAX_FILE_BYTES) throw new LangPackError(`${label} is larger than 2 MB`);
  try { return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, '')); } catch (e) { throw new LangPackError(`${label}: invalid JSON (${e.message})`); }
}

/** Reads and validates a pack from a folder (pack.json + messages.json). */
export async function readPackDir(dir, opts) {
  return validatePack(await readJsonFile(join(dir, 'pack.json'), 'pack.json'), await readJsonFile(join(dir, 'messages.json'), 'messages.json'), opts);
}

/** Codes of installed packs (synchronous: the config uses it before anything else starts). Broken folders are ignored. */
export function installedCodes(langsDir, publicDir) {
  let names;
  try { names = readdirSync(langsDir); } catch { return []; }
  return names.filter((n) => CODE_RE.test(n) && !BUILTIN.has(n) && !RESERVED.has(n) && !(publicDir && existsSync(join(publicDir, n))) && existsSync(join(langsDir, n, 'messages.json'))).sort();
}

async function listDir(dir, extra) {
  let names;
  try { names = await readdir(dir); } catch { return []; }
  const out = [];
  for (const code of names.filter((n) => CODE_RE.test(n)).sort()) {
    try {
      const pack = await readJsonFile(join(dir, code, 'pack.json'), 'pack.json');
      const { meta } = validatePack(pack, {}, { expectCode: code });
      out.push({ ...meta, ...(extra ? extra(pack) : {}) });
    } catch { /* a broken folder is not listed */ }
  }
  return out;
}

/** Installed packs: [{ code, title, version, source }]. */
export const listInstalled = (config) => listDir(config.dirs.langs, (p) => ({ source: isObject(p.source) ? p.source : { type: 'unknown' } }));
/** Packs shipped with the template (packs/): [{ code, title, version }]. */
export const listBundled = (config) => listDir(config.dirs.packs);

// --- lock (langs.lock): reproducible installs on a clean clone -------------------------------------
function checkedTag(tag, code) {
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) throw new LangPackError(LANG_LOCK_FILE + ': invalid tag for "' + code + '"');
  return tag;
}

export async function readLangLock(root) {
  let text;
  try { text = await readFile(join(root, LANG_LOCK_FILE), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { languages: {} }; throw e; }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new LangPackError(`${LANG_LOCK_FILE}: invalid JSON (${e.message})`); }
  if (!isObject(data) || !isObject(data.languages)) throw new LangPackError(`${LANG_LOCK_FILE}: an object { "languages": { ... } } was expected`);
  const languages = {};
  for (const [code, e] of Object.entries(data.languages)) {
    if (!CODE_RE.test(code) || !isObject(e)) throw new LangPackError(`${LANG_LOCK_FILE}: invalid entry "${code}"`);
    if (e.type === 'bundled') languages[code] = { type: 'bundled' };
    else if (e.type === 'github' && typeof e.url === 'string' && /^[0-9a-f]{40}$/.test(e.sha ?? '')) languages[code] = { type: 'github', url: parseSource(e.url).url, tag: e.tag == null ? null : checkedTag(e.tag, code), sha: e.sha };
    else throw new LangPackError(`${LANG_LOCK_FILE}: invalid entry "${code}"`);
  }
  return { languages };
}

async function writeLangLock(root, lock) {
  const languages = Object.fromEntries(Object.keys(lock.languages).sort().map((c) => [c, lock.languages[c]]));
  const file = join(root, LANG_LOCK_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    await writeFile(tmp, JSON.stringify({ languages }, null, 2) + '\n', 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

// Installs and removals run one at a time (the lock file is read-modify-written, folders are swapped by rename).
let chain = Promise.resolve();
export const exclusive = (fn) => {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
};

/** Removes leftovers of crashed installs (.tmp-*, .old-*, .dl-* older than an hour). */
async function sweep(langsDir) {
  let names;
  try { names = await readdir(langsDir); } catch { return; }
  for (const n of names) {
    if (!/^\.(?:tmp|old|dl)-/.test(n)) continue;
    try { if (Date.now() - (await lstat(join(langsDir, n))).mtimeMs > 3_600_000) await rm(join(langsDir, n), { recursive: true, force: true }); } catch { /* busy: next time */ }
  }
}

// --- install and remove ----------------------------------------------------------------------------

/** Writes a validated pack to data/langs/<code>/ (through a temporary folder; an existing pack is replaced). */
async function writePack(config, { meta, messages }, source) {
  const langsDir = config.dirs.langs;
  if (config.dirs.public && existsSync(join(config.dirs.public, meta.code))) throw new LangPackError('the code "' + meta.code + '" is the name of a folder or file in public/ and would shadow it');
  await mkdir(langsDir, { recursive: true });
  await sweep(langsDir);
  const stage = join(langsDir, `.tmp-${randomBytes(6).toString('hex')}`);
  const target = join(langsDir, meta.code);
  const old = join(langsDir, `.old-${randomBytes(6).toString('hex')}`);
  await mkdir(stage);
  let moved = false;
  try {
    await writeFile(join(stage, 'pack.json'), JSON.stringify({ ...meta, source, installedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
    await writeFile(join(stage, 'messages.json'), JSON.stringify(messages, null, 2) + '\n', 'utf8');
    if (existsSync(target)) { await rename(target, old); moved = true; }
    try {
      await rename(stage, target);
    } catch (err) {
      if (moved) await rename(old, target); // put the previous version back
      throw err;
    }
    if (moved) await rm(old, { recursive: true, force: true, maxRetries: 3 });
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
  return meta;
}

async function remember(config, code, entry) {
  const lock = await readLangLock(config.root);
  if (entry) lock.languages[code] = entry; else delete lock.languages[code];
  await writeLangLock(config.root, lock);
}

/** Installs a pack that ships with the template (packs/<code>/). Returns the pack's meta. */
export const installBundled = (config, code, opts) => exclusive(() => installBundledNow(config, code, opts));
async function installBundledNow(config, code, { coreVersion, lock = true } = {}) {
  if (typeof code !== 'string' || !CODE_RE.test(code)) throw new LangPackError('invalid language code');
  const pack = await readPackDir(join(config.dirs.packs, code), { coreVersion, expectCode: code }).catch((e) => {
    throw e instanceof LangPackError && /is missing/.test(e.message) ? new LangPackError(`no bundled pack for "${code}"`) : e;
  });
  const meta = await writePack(config, pack, { type: 'bundled' });
  if (lock) await remember(config, code, { type: 'bundled' });
  return meta;
}

/**
 * Installs a pack from https://github.com/<owner>/<repository>[@tag] (pack.json and messages.json at the repository root).
 * Only the two JSON files are read; the repository is downloaded to a temporary folder and discarded.
 * deps.git can be replaced in tests.
 */
export const installFromGithub = (config, text, opts) => exclusive(() => installFromGithubNow(config, text, opts));
async function installFromGithubNow(config, text, { coreVersion, deps = {}, lock = true } = {}) {
  const git = deps.git ?? realGit;
  const { url, tag: wanted } = parseSource(text);
  let tag = wanted;
  if (!tag) tag = latestTag((await git.lsRemoteTags(url)).map((t) => t.name)) ?? null; // no tags: the main branch
  await mkdir(config.dirs.langs, { recursive: true });
  const tmp = join(config.dirs.langs, `.dl-${randomBytes(6).toString('hex')}`);
  await mkdir(tmp);
  try {
    const sha = await git.clone(url, tag, join(tmp, 'repo'));
    const pack = await readPackDir(join(tmp, 'repo'), { coreVersion });
    const source = { type: 'github', url, tag, sha };
    const meta = await writePack(config, pack, source);
    if (lock) await remember(config, meta.code, source);
    return { ...meta, source };
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Reinstalls packs listed in langs.lock that are missing from data/langs (a clean clone). Returns the codes installed. */
export const restoreFromLock = (config, opts) => exclusive(() => restoreFromLockNow(config, opts));
async function restoreFromLockNow(config, { coreVersion, deps = {} } = {}) {
  const git = deps.git ?? realGit;
  const { languages } = await readLangLock(config.root);
  const done = [];
  for (const [code, e] of Object.entries(languages)) {
    if (existsSync(join(config.dirs.langs, code, 'messages.json'))) continue;
    if (e.type === 'bundled') { await installBundledNow(config, code, { coreVersion, lock: false }); done.push(code); continue; }
    await mkdir(config.dirs.langs, { recursive: true });
    const tmp = join(config.dirs.langs, `.dl-${randomBytes(6).toString('hex')}`);
    await mkdir(tmp);
    try {
      await git.fetchSha(e.url, e.sha, join(tmp, 'repo'));
      const pack = await readPackDir(join(tmp, 'repo'), { coreVersion, expectCode: code });
      await writePack(config, pack, { type: 'github', url: e.url, tag: e.tag, sha: e.sha });
      done.push(code);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return done;
}

/** Removes an installed pack (the language disappears after a restart unless it is also listed in LANGS). */
export const removePack = (config, code, opts) => exclusive(() => removePackNow(config, code, opts));
async function removePackNow(config, code, { lock = true } = {}) {
  if (typeof code !== 'string' || !CODE_RE.test(code) || BUILTIN.has(code)) throw new LangPackError('invalid language code');
  const dir = join(config.dirs.langs, code);
  if (!existsSync(dir)) throw new LangPackError(`the language "${code}" is not installed`);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  if (lock) await remember(config, code, null);
}
