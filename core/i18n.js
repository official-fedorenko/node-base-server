// Dictionaries and translation. Flat keys like menu.home in the project's i18n/<lang>.json and in modules/<name>/i18n/<lang>.json.
// Module keys must start with "<module name>.", otherwise they would collide with others. Placeholders in strings: {name}.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const LANG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const KEY_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const PARAM_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export class I18nError extends Error {
  constructor(message) { super(message); this.name = 'I18nError'; }
}

async function readDict(file, owner) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw new I18nError(`${file}: invalid JSON (${e.message})`); }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new I18nError(`${file}: expected a "key: string" object`);
  const dict = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (!KEY_RE.test(key)) throw new I18nError(`${file}: invalid key "${key.slice(0, 60)}"`);
    if (typeof value !== 'string') throw new I18nError(`${file}: value of key "${key}" must be a string (dictionaries are flat)`);
    if (owner && !key.startsWith(`${owner}.`)) throw new I18nError(`${file}: key "${key}" must start with "${owner}."`);
    dict[key] = value;
  }
  return dict;
}

/**
 * Loads dictionaries. options: langs, defaultLang, dir (the project's i18n/), modules [{name, dir}] (module folders),
 * log (warn, error), packsDir (installed language packs: <packsDir>/<lang>/messages.json). Returns { t(lang, key, params) }.
 * The result of t() is plain text: escape it in HTML (the template's {{t}} does this itself); translations contain no markup.
 * Core and module dictionaries are merged; a key repeated in two sources is a load error.
 */
export async function loadI18n({ langs, defaultLang, dir, modules = [], log, packsDir }) {
  const dicts = new Map();
  for (const lang of langs) {
    if (!LANG_RE.test(lang)) throw new I18nError(`invalid language code "${lang}"`);
    const merged = Object.create(null);
    const sources = [{ file: join(dir, `${lang}.json`), owner: null }, ...modules.map((m) => ({ file: join(m.dir, 'i18n', `${lang}.json`), owner: m.name }))];
    if (packsDir) sources.push({ file: join(packsDir, lang, 'messages.json'), owner: null, pack: true });
    for (const { file, owner, pack } of sources) {
      try {
        const dict = await readDict(file, owner);
        if (!dict) continue;
        for (const key of Object.keys(dict)) {
          if (key in merged && !pack) throw new I18nError(`${file}: key "${key}" is already defined in another dictionary`);
        }
        Object.assign(merged, dict);
      } catch (err) {
        // A project dictionary error stops startup; a module dictionary or a language pack is skipped (like any module failure).
        if (!(owner || pack) || !(err instanceof I18nError) || !log) throw err;
        log.error(`i18n: ${pack ? `language pack ${lang}` : `dictionary of module ${owner}`} skipped: ${err.message}`);
      }
    }
    dicts.set(lang, merged);
  }
  const warned = new Set();
  const MAX_WARNED = 500; // keys may come from data: memory and the log must not grow without bound
  const warnOnce = (id, message) => {
    if (!log || warned.has(id)) return;
    if (warned.size >= MAX_WARNED) { if (warned.size === MAX_WARNED) { warned.add('*limit'); log.warn('i18n: too many missing keys, warnings stopped'); } return; }
    warned.add(id);
    log.warn(message);
  };

  function t(lang, key, params) {
    key = String(key);
    if (!KEY_RE.test(key)) return key; // not a dictionary key (e.g. user data): no warning
    let text = dicts.get(lang)?.[key];
    if (text === undefined && lang !== defaultLang) {
      text = dicts.get(defaultLang)?.[key];
      if (text !== undefined) warnOnce(`${lang}|${key}`, `i18n: no translation for "${key.slice(0, 80)}" in language ${lang}, using ${defaultLang}`);
    }
    if (text === undefined && lang !== 'en' && defaultLang !== 'en') text = dicts.get('en')?.[key]; // English is built into every module
    if (text === undefined) {
      warnOnce(`*|${key}`, `i18n: no key "${key.slice(0, 80)}"`);
      return key;
    }
    if (!params) return text;
    return text.replace(PARAM_RE, (whole, name) => {
      const v = Object.hasOwn(params, name) ? params[name] : undefined;
      return ['string', 'number', 'bigint', 'boolean'].includes(typeof v) ? String(v) : whole;
    });
  }

  return { t };
}
