// Словари и перевод. Плоские ключи вида menu.home в i18n/<язык>.json проекта и в modules/<имя>/i18n/<язык>.json.
// Ключи модуля обязаны начинаться с «<имя модуля>.», иначе столкнутся с чужими. Подстановки в строках: {name}.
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
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw new I18nError(`${file}: неверный JSON (${e.message})`); }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new I18nError(`${file}: ожидался объект «ключ: строка»`);
  const dict = Object.create(null);
  for (const [key, value] of Object.entries(data)) {
    if (!KEY_RE.test(key)) throw new I18nError(`${file}: недопустимый ключ «${key.slice(0, 60)}»`);
    if (typeof value !== 'string') throw new I18nError(`${file}: значение ключа «${key}» должно быть строкой (словари плоские)`);
    if (owner && !key.startsWith(`${owner}.`)) throw new I18nError(`${file}: ключ «${key}» должен начинаться с «${owner}.»`);
    dict[key] = value;
  }
  return dict;
}

/**
 * Загружает словари. options: langs, defaultLang, dir (i18n/ проекта), modules [{name, dir}] (папки модулей),
 * log (warn, error). Возвращает { t(lang, key, params) }.
 * Результат t() — обычный текст: в HTML его нужно экранировать (шаблонный {{t}} делает это сам), разметки в переводах нет.
 * Словарь ядра и модулей объединяются; повторяющийся ключ в двух источниках — ошибка загрузки.
 */
export async function loadI18n({ langs, defaultLang, dir, modules = [], log }) {
  const dicts = new Map();
  for (const lang of langs) {
    if (!LANG_RE.test(lang)) throw new I18nError(`недопустимый код языка «${lang}»`);
    const merged = Object.create(null);
    const sources = [{ file: join(dir, `${lang}.json`), owner: null }, ...modules.map((m) => ({ file: join(m.dir, 'i18n', `${lang}.json`), owner: m.name }))];
    for (const { file, owner } of sources) {
      try {
        const dict = await readDict(file, owner);
        if (!dict) continue;
        for (const key of Object.keys(dict)) {
          if (key in merged) throw new I18nError(`${file}: ключ «${key}» уже определён в другом словаре`);
        }
        Object.assign(merged, dict);
      } catch (err) {
        // Ошибка словаря проекта останавливает старт, словарь модуля пропускается (как и сбой модуля).
        if (!owner || !(err instanceof I18nError) || !log) throw err;
        log.error(`i18n: словарь модуля ${owner} пропущен: ${err.message}`);
      }
    }
    dicts.set(lang, merged);
  }
  const warned = new Set();
  const MAX_WARNED = 500; // ключи могут прийти из данных: память и лог не должны расти безгранично
  const warnOnce = (id, message) => {
    if (!log || warned.has(id)) return;
    if (warned.size >= MAX_WARNED) { if (warned.size === MAX_WARNED) { warned.add('*limit'); log.warn('i18n: слишком много отсутствующих ключей, предупреждения прекращены'); } return; }
    warned.add(id);
    log.warn(message);
  };

  function t(lang, key, params) {
    key = String(key);
    if (!KEY_RE.test(key)) return key; // не ключ словаря (например данные пользователя): без предупреждения
    let text = dicts.get(lang)?.[key];
    if (text === undefined && lang !== defaultLang) {
      text = dicts.get(defaultLang)?.[key];
      if (text !== undefined) warnOnce(`${lang}|${key}`, `i18n: нет перевода «${key.slice(0, 80)}» для языка ${lang}, взят ${defaultLang}`);
    }
    if (text === undefined) {
      warnOnce(`*|${key}`, `i18n: нет ключа «${key.slice(0, 80)}»`);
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
