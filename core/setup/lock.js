// modules.lock: installed external modules (url, tag, commit SHA, version, npm package versions). Committed to git.
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export const LOCK_FILE = 'modules.lock';

/** Entry validation. Throws an Error with a clear message: a corrupted lock cannot be used for installation. */
function checkEntry(name, e) {
  const bad = (why) => { throw new Error(`modules.lock: entry "${name}": ${why}`); };
  if (!NAME_RE.test(name)) bad('invalid name');
  if (e === null || typeof e !== 'object' || Array.isArray(e)) bad('an object was expected');
  if (e.type === 'package') { // installed from a signed package (see core/pkg.js): no repository
    if (typeof e.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(e.version)) bad('version: X.Y.Z');
    if (typeof e.signer !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(e.signer)) bad('signer: a key id');
    if (typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) bad('sha256: 64 hexadecimal characters');
    const pnpm = e.npm ?? {};
    if (pnpm === null || typeof pnpm !== 'object' || Array.isArray(pnpm)) bad('npm: an object "package: version"');
    for (const [pkg, v] of Object.entries(pnpm)) if (typeof v !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(v)) bad(`npm.${pkg}: an exact version is required`);
    return;
  }
  if (typeof e.url !== 'string' || !URL_RE.test(e.url)) bad('url must be https://github.com/owner/repository');
  if (e.tag !== null && !(typeof e.tag === 'string' && TAG_RE.test(e.tag))) bad('tag: a string or null');
  if (typeof e.sha !== 'string' || !SHA_RE.test(e.sha)) bad('sha: 40 hexadecimal characters');
  if (typeof e.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(e.version)) bad('version: X.Y.Z');
  const npm = e.npm ?? {};
  if (npm === null || typeof npm !== 'object' || Array.isArray(npm)) bad('npm: an object "package: version"');
  for (const [pkg, v] of Object.entries(npm)) if (typeof v !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(v)) bad(`npm.${pkg}: an exact version is required`);
}

/** Reads modules.lock. No file: an empty list. */
export async function readLock(root) {
  let text;
  try { text = await readFile(join(root, LOCK_FILE), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { modules: {} }; throw e; }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new Error(`modules.lock: invalid JSON (${e.message})`); }
  if (data === null || typeof data !== 'object' || data.modules === null || typeof data.modules !== 'object' || Array.isArray(data.modules)) {
    throw new Error('modules.lock: an object { "modules": { ... } } was expected');
  }
  for (const [name, e] of Object.entries(data.modules)) checkEntry(name, e);
  return { modules: { ...data.modules } };
}

/** Writes modules.lock: keys are sorted so that changes in git are readable. Written through a temporary file. */
export async function writeLock(root, lock) {
  const modules = {};
  for (const name of Object.keys(lock.modules).sort()) {
    const e = lock.modules[name];
    checkEntry(name, e);
    const npm = Object.fromEntries(Object.entries(e.npm ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    modules[name] = e.type === 'package'
      ? { type: 'package', version: e.version, signer: e.signer, sha256: e.sha256, npm }
      : { url: e.url, tag: e.tag, sha: e.sha, version: e.version, npm };
  }
  const file = join(root, LOCK_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    await writeFile(tmp, JSON.stringify({ modules }, null, 2) + '\n', 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

const SOURCE_RE = /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:@([^@\s]+))?$/;

/** "https://github.com/o/r@v1.2.0" -> { url, tag }. Other transports and addresses are rejected. */
export function parseSource(text) {
  const m = typeof text === 'string' && text.length <= 200 ? SOURCE_RE.exec(text.trim()) : null;
  if (!m) throw new Error('Module address: only https://github.com/<owner>/<repository>[@tag] (other transports and private repositories are not supported)');
  const [, url, tag] = m;
  if (/^https:\/\/github\.com\/\.\.?\//.test(url) || /\/\.\.?$/.test(url) || /\/\.\.?(?:\.git)?$/.test(url)) throw new Error('Module address: invalid repository name');
  if (tag !== undefined && !TAG_RE.test(tag)) throw new Error('Tag: Latin letters, digits, dot, hyphen, plus and underscore, at most 64 characters');
  return { url, tag: tag ?? null };
}
