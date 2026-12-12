// modules.lock: установленные внешние модули (адрес, тег, SHA коммита, версия, версии npm-пакетов). Коммитится в git.
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export const LOCK_FILE = 'modules.lock';

/** Проверка записи. Бросает Error с понятным текстом: испорченный lock нельзя использовать для установки. */
function checkEntry(name, e) {
  const bad = (why) => { throw new Error(`modules.lock: запись «${name}»: ${why}`); };
  if (!NAME_RE.test(name)) bad('недопустимое имя');
  if (e === null || typeof e !== 'object' || Array.isArray(e)) bad('ожидался объект');
  if (typeof e.url !== 'string' || !URL_RE.test(e.url)) bad('url должен быть https://github.com/владелец/репозиторий');
  if (e.tag !== null && !(typeof e.tag === 'string' && TAG_RE.test(e.tag))) bad('tag: строка или null');
  if (typeof e.sha !== 'string' || !SHA_RE.test(e.sha)) bad('sha: 40 шестнадцатеричных символов');
  if (typeof e.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(e.version)) bad('version: X.Y.Z');
  const npm = e.npm ?? {};
  if (npm === null || typeof npm !== 'object' || Array.isArray(npm)) bad('npm: объект «пакет: версия»');
  for (const [pkg, v] of Object.entries(npm)) if (typeof v !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(v)) bad(`npm.${pkg}: нужна точная версия`);
}

/** Читает modules.lock. Нет файла: пустой список. */
export async function readLock(root) {
  let text;
  try { text = await readFile(join(root, LOCK_FILE), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { modules: {} }; throw e; }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new Error(`modules.lock: неверный JSON (${e.message})`); }
  if (data === null || typeof data !== 'object' || data.modules === null || typeof data.modules !== 'object' || Array.isArray(data.modules)) {
    throw new Error('modules.lock: ожидался объект { "modules": { ... } }');
  }
  for (const [name, e] of Object.entries(data.modules)) checkEntry(name, e);
  return { modules: { ...data.modules } };
}

/** Записывает modules.lock: ключи отсортированы, чтобы изменения в git были читаемыми. Запись через временный файл. */
export async function writeLock(root, lock) {
  const modules = {};
  for (const name of Object.keys(lock.modules).sort()) {
    const e = lock.modules[name];
    checkEntry(name, e);
    modules[name] = { url: e.url, tag: e.tag, sha: e.sha, version: e.version, npm: Object.fromEntries(Object.entries(e.npm ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) };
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

/** «https://github.com/o/r@v1.2.0» -> { url, tag }. Другие транспорты и адреса отклоняются. */
export function parseSource(text) {
  const m = typeof text === 'string' && text.length <= 200 ? SOURCE_RE.exec(text.trim()) : null;
  if (!m) throw new Error('Адрес модуля: только https://github.com/<владелец>/<репозиторий>[@тег] (другие транспорты и приватные репозитории не поддерживаются)');
  const [, url, tag] = m;
  if (/\/\.\.?$/.test(url) || /\/\.\.?(?:\.git)?$/.test(url)) throw new Error('Адрес модуля: недопустимое имя репозитория');
  if (tag !== undefined && !TAG_RE.test(tag)) throw new Error('Тег: латиница, цифры, точка, дефис, плюс и подчёркивание, не больше 64 символов');
  return { url, tag: tag ?? null };
}
