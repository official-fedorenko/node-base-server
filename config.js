// Чтение .env и настроек. Переменные окружения процесса сильнее файла .env.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export class ConfigError extends Error {
  constructor(problems) {
    super('Ошибки в настройках:\n- ' + problems.join('\n- '));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

// Коды, которые совпали бы со служебным первым сегментом пути.
const RESERVED_LANGS = new Set(['api']);

const ROOT = dirname(fileURLToPath(import.meta.url));

/** Разбор текста .env в объект. Без подстановок переменных и многострочных значений. */
export function parseEnv(text) {
  const out = {};
  for (let line of String(text).replace(/^﻿/, '').split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trimStart();
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.indexOf(quote, 1) > 0) {
      // Значение в кавычках: всё до закрывающей кавычки, хвост (комментарий) отбрасываем.
      value = value.slice(1, value.indexOf(quote, 1));
    } else {
      // Без кавычек: комментарий начинается с « #».
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trimEnd();
    }
    out[key] = value;
  }
  return out;
}

function readEnvFile(path) {
  try {
    return parseEnv(readFileSync(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

/**
 * Собирает настройки. Параметры (для тестов и setup.js): root, env (вместо process.env), file (имя файла; null: не читать).
 * Пустая строка в окружении считается «не задано».
 * requireSecret: в production пустой SESSION_SECRET — ошибка (setup.js передаёт false: секрета там ещё нет).
 */
export function loadConfig({ root = ROOT, env = process.env, file = '.env', requireSecret = true } = {}) {
  const merged = { ...(file === null ? {} : readEnvFile(join(root, file))) }; // file: null, файл не читаем
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') merged[k] = v;

  const problems = [];
  const str = (key, def) => (merged[key] === undefined || merged[key] === '' ? def : merged[key]);
  const int = (key, def, min, max = Number.MAX_SAFE_INTEGER) => {
    const raw = str(key, undefined);
    if (raw === undefined) return def;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) {
      problems.push(`${key}: нужно целое число от ${min} до ${max}, получено «${raw}»`);
      return def;
    }
    return n;
  };

  const nodeEnv = str('NODE_ENV', 'development');
  const port = int('PORT', 3000, 0, 65535);

  // При PORT=0 (случайный порт, тесты) адрес по умолчанию не вычисляется: SITE_URL обязателен.
  let siteUrl = str('SITE_URL', port > 0 ? `http://localhost:${port}` : '');
  if (!siteUrl) {
    problems.push('SITE_URL: при PORT=0 адрес сайта нужно задать явно');
  } else {
    try {
      const u = new URL(siteUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('схема');
      siteUrl = u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/$/, ''));
    } catch {
      problems.push(`SITE_URL: нужен адрес http:// или https://, получено «${siteUrl}»`);
    }
  }

  const langs = str('LANGS', 'en').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!langs.length || langs.some((l) => !/^[a-z]{2,3}$/.test(l)) || new Set(langs).size !== langs.length) {
    problems.push('LANGS: список уникальных кодов языков через запятую, например lt,en,ru');
  }
  const reserved = langs.filter((l) => RESERVED_LANGS.has(l));
  if (reserved.length) problems.push(`LANGS: коды ${reserved.join(', ')} зарезервированы под служебные пути`);
  const defaultLang = str('DEFAULT_LANG', langs[0] ?? 'en').toLowerCase();
  if (!langs.includes(defaultLang)) problems.push(`DEFAULT_LANG: «${defaultLang}» нет в LANGS`);

  const cookieRaw = str('COOKIE_SECURE', '');
  let cookieSecure = null; // null: определяется по X-Forwarded-Proto при TRUST_PROXY
  if (cookieRaw) {
    if (!['true', 'false'].includes(cookieRaw.toLowerCase())) problems.push('COOKIE_SECURE: true, false или пусто');
    else cookieSecure = cookieRaw.toLowerCase() === 'true';
  }

  const sessionSecret = str('SESSION_SECRET', '');
  if (requireSecret && nodeEnv === 'production' && !sessionSecret) {
    problems.push('SESSION_SECRET: в production нужен непустой секрет (его создаёт node setup.js)');
  }

  const pgUrl = str('PG_URL', '');
  if (pgUrl && !/^postgres(?:ql)?:\/\/[^\s]+$/.test(pgUrl)) problems.push('PG_URL: адрес вида postgres://пользователь:пароль@хост:5432/база или пусто');

  const cfg = {
    root,
    nodeEnv,
    isProd: nodeEnv === 'production',
    port,
    host: str('HOST', ''), // пусто: все интерфейсы; за прокси лучше 127.0.0.1
    siteUrl,
    langs,
    defaultLang,
    multiLang: langs.length > 1,
    sessionSecret,
    sessionTtl: int('SESSION_TTL', 2592000, 60),
    cookieSecure,
    trustProxy: int('TRUST_PROXY', 0, 0, 10),
    pgUrl,
    logKeepDays: int('LOG_KEEP_DAYS', 14, 1),
    backupKeep: int('BACKUP_KEEP', 7, 1),
    dirs: {
      public: join(root, 'public'),
      views: join(root, 'views'),
      i18n: join(root, 'i18n'),
      modules: join(root, 'modules'),
      data: join(root, 'data'),
      logs: join(root, 'logs'),
    },
  };

  if (problems.length) throw new ConfigError(problems);
  Object.freeze(cfg.langs);
  Object.freeze(cfg.dirs);
  return Object.freeze(cfg);
}
