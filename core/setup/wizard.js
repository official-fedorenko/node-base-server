// Мастер установки: создаёт или дополняет .env. Заданные значения не перезаписываются,
// спрашивается только недостающее. Без диалога (CI, Docker) значения берутся из флагов и окружения.
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { parseEnv, loadConfig, ConfigError } from '../../config.js';
import { setEnvValue } from './env.js';

// Вопросы мастера. flag: имя флага командной строки; значение также берётся из переменной окружения KEY.
const QUESTIONS = [
  { key: 'PORT', flag: 'port', label: 'Порт', fallback: '3000' },
  { key: 'SITE_URL', flag: 'site-url', label: 'Адрес сайта (SITE_URL, нужен для canonical, sitemap и CSRF)', fallback: (v) => `http://localhost:${v.PORT}` },
  { key: 'LANGS', flag: 'langs', label: 'Языки через запятую (один язык = без префикса в адресах)', fallback: 'lt,en,ru' },
  { key: 'DEFAULT_LANG', flag: 'default-lang', label: 'Язык по умолчанию', fallback: (v) => v.LANGS.split(',')[0].trim() },
  { key: 'TRUST_PROXY', flag: 'trust-proxy', label: 'Число доверенных обратных прокси (0 = без прокси)', fallback: '0' },
  // Необязательный: пустой ответ = без Postgres (SQLite есть всегда).
  { key: 'PG_URL', flag: 'pg-url', label: 'Подключить Postgres? Строка подключения (пустой ответ = нет)', optional: true },
];
// Задаётся только явно (флаг или окружение), вопросом не спрашивается.
const SILENT = [{ key: 'NODE_ENV', flag: 'node-env' }];
const NODE_ENVS = ['development', 'production', 'test'];
const MAX_ATTEMPTS = 3;
const MIN_SECRET_LENGTH = 32;

const nonEmpty = (v) => (v !== undefined && v !== '' ? v : undefined);
// Значение для вывода: управляющие символы показываются экранированной строкой, чтобы не подделать строку лога.
const show = (v) => (/[\x00-\x1f\x7f]/.test(v) ? JSON.stringify(v) : v);

/**
 * Собирает недостающие значения. ask(label, default) -> Promise<string> передаётся в интерактивном режиме.
 * Флаг вопроса не вызывает. Переменная окружения без диалога берётся как есть, а в диалоге становится
 * подсказкой (в окружении чужой оболочки бывают PORT и NODE_ENV, которых вы не хотели).
 * Возвращает { values, typed (введено руками), defaulted (взято значение по умолчанию) }.
 */
async function collect({ current, example, flags, env, ask, out, typedBefore = {} }) {
  const values = {};
  const typed = {};
  const defaulted = new Set();
  for (const q of [...SILENT, ...QUESTIONS]) {
    const flagValue = nonEmpty(flags[q.flag]);
    const envValue = nonEmpty(env[q.key]);
    if (nonEmpty(current[q.key])) {
      if (q.fallback || q.optional || flagValue || envValue) out(`${q.key}: уже задан в .env, не меняю`);
      continue;
    }
    if (flagValue !== undefined) { values[q.key] = flagValue; out(q.optional ? `${q.key}: из флага` : `${q.key}=${show(flagValue)} (из флага)`); continue; }
    if (q.optional) {
      if (envValue !== undefined && !ask) { values[q.key] = envValue; out(`${q.key}: из переменной окружения`); } // строка с паролем в вывод не попадает
      else if (ask) { const answer = await ask(q.label, ''); if (answer) { typed[q.key] = answer; values[q.key] = answer; } }
      continue;
    }
    if (!q.fallback) { // тихий ключ: только явное значение
      if (envValue !== undefined) { values[q.key] = envValue; out(`${q.key}=${show(envValue)} (из переменной окружения)`); }
      continue;
    }
    if (envValue !== undefined && !ask) { values[q.key] = envValue; out(`${q.key}=${show(envValue)} (из переменной окружения)`); continue; }
    // Значение по умолчанию: введённое ранее, из окружения, вычисляемое от ответов, из .env.example, встроенное.
    const known = { ...example, ...current, ...values };
    const computed = typeof q.fallback === 'function' ? q.fallback(known) : nonEmpty(example[q.key]) ?? q.fallback;
    const def = typedBefore[q.key] ?? envValue ?? computed;
    const answer = ask ? await ask(q.label, def) : '';
    if (answer) typed[q.key] = answer;
    else if (def === computed) defaulted.add(q.key);
    values[q.key] = answer || def;
  }
  return { values, typed, defaulted };
}

/** Ключ из сообщения проблемы конфига («PORT: ...»). */
const problemKey = (problem) => /^([A-Z][A-Z0-9_]*):/.exec(problem)?.[1];

/** Проверки мастера сверх loadConfig. */
function extraProblems(final, defaulted) {
  const problems = [];
  if (final.NODE_ENV && !NODE_ENVS.includes(final.NODE_ENV)) problems.push(`NODE_ENV: ${NODE_ENVS.join(', ')}`);
  if (final.NODE_ENV === 'production' && defaulted.has('SITE_URL')) {
    problems.push('SITE_URL: для production задайте адрес сайта явно (--site-url), иначе CSRF и canonical будут смотреть на localhost');
  }
  return problems;
}

/** Запись через временный файл и rename: сбой посреди записи не оставит обрезанный .env с секретами. */
async function replaceFile(path, text) {
  const tmp = `${path}.tmp`;
  try {
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Создаёт или дополняет .env. Возвращает { created, written: [ключи], secretGenerated }.
 * options: root, flags (из командной строки), env, ask (или undefined без диалога), out (вывод).
 * Права 0600 действуют на Linux и macOS, на Windows файл наследует права папки.
 */
export async function runWizard({ root, flags = {}, env = process.env, ask, out = () => {} }) {
  const envPath = join(root, '.env');
  let existing = null;
  try { existing = await readFile(envPath, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  let exampleText = '';
  try { exampleText = await readFile(join(root, '.env.example'), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }

  const current = existing ? parseEnv(existing) : {};
  const example = parseEnv(exampleText);

  let values;
  let defaulted;
  let typedBefore = {};
  for (let attempt = 1; ; attempt++) {
    const collected = await collect({ current, example, flags, env, ask, out, typedBefore });
    ({ values, defaulted } = collected);
    typedBefore = collected.typed;
    const final = { ...example, ...current, ...values };
    try {
      // Проверяем итоговый набор теми же правилами, что и сервер (файл не читаем, только значения).
      loadConfig({ root, file: null, env: { ...final, SESSION_SECRET: 'x' }, requireSecret: false });
      const extra = extraProblems(final, defaulted);
      if (extra.length) throw new ConfigError(extra);
      break;
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      // Неверное значение лежит в самом .env: мастер его не правит, повторные вопросы бессмысленны.
      if (err.problems.some((p) => nonEmpty(current[problemKey(p)]) !== undefined)) {
        throw new ConfigError(err.problems.map((p) => (nonEmpty(current[problemKey(p)]) !== undefined ? `${p} (значение задано в .env, исправьте его там)` : p)));
      }
      if (!ask || attempt >= MAX_ATTEMPTS) throw err;
      out(err.message);
      out('Повторите ввод.');
      flags = {}; // явные значения только что оказались неверными, спрашиваем заново
      env = {};
    }
  }
  if (!ask && defaulted.size) {
    out(`Без вопросов взяты значения по умолчанию: ${[...defaulted].join(', ')}. Свои задайте флагами (--help) или запустите мастер в терминале.`);
  }

  let secretGenerated = false;
  if (!nonEmpty(current.SESSION_SECRET)) {
    const given = nonEmpty(env.SESSION_SECRET);
    if (given !== undefined) {
      if (given.length < MIN_SECRET_LENGTH) throw new ConfigError([`SESSION_SECRET: не короче ${MIN_SECRET_LENGTH} символов`]);
      values.SESSION_SECRET = given; // значение не выводим
    } else {
      values.SESSION_SECRET = randomBytes(32).toString('base64url');
      secretGenerated = true;
    }
  }

  const created = existing === null;
  // В новом файле значения из .env.example только образцы: ответы мастера их заменяют.
  // В существующем .env заданное не трогаем (collect уже пропустил такие ключи).
  let text = existing ?? exampleText;
  for (const [key, value] of Object.entries(values)) text = setEnvValue(text, key, value, { force: created });
  if (created) {
    // 'wx': не затираем .env, появившийся между проверкой и записью.
    await writeFile(envPath, text, { flag: 'wx', mode: 0o600 });
  } else if (text !== existing) {
    await replaceFile(envPath, text);
  }
  return { created, written: Object.keys(values), secretGenerated };
}
