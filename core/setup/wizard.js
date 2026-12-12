// Setup wizard: creates or completes .env. Values that are already set are not overwritten,
// only the missing ones are asked. Without a dialog (CI, Docker) values come from flags and the environment.
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { parseEnv, loadConfig, ConfigError } from '../../config.js';
import { setEnvValue } from './env.js';

// Wizard questions. flag: command-line flag name; the value is also taken from the environment variable KEY.
const QUESTIONS = [
  { key: 'PORT', flag: 'port', label: 'Port', fallback: '3000' },
  { key: 'SITE_URL', flag: 'site-url', label: 'Site URL (SITE_URL, needed for canonical, sitemap and CSRF)', fallback: (v) => `http://localhost:${v.PORT}` },
  { key: 'LANGS', flag: 'langs', label: 'Languages, comma-separated (one language = no prefix in URLs)', fallback: 'en,lt,ru' },
  { key: 'DEFAULT_LANG', flag: 'default-lang', label: 'Default language', fallback: (v) => v.LANGS.split(',')[0].trim() },
  { key: 'TRUST_PROXY', flag: 'trust-proxy', label: 'Number of trusted reverse proxies (0 = no proxy)', fallback: '0' },
  // Optional: an empty answer = no Postgres (SQLite is always there).
  { key: 'PG_URL', flag: 'pg-url', label: 'Connect Postgres? Connection string (empty answer = no)', optional: true },
];
// Set only explicitly (flag or environment), never asked as a question.
const SILENT = [{ key: 'NODE_ENV', flag: 'node-env' }];
const NODE_ENVS = ['development', 'production', 'test'];
const MAX_ATTEMPTS = 3;
const MIN_SECRET_LENGTH = 32;

const nonEmpty = (v) => (v !== undefined && v !== '' ? v : undefined);
// Value for output: control characters are shown as an escaped string so a log line cannot be forged.
const show = (v) => (/[\x00-\x1f\x7f]/.test(v) ? JSON.stringify(v) : v);

/**
 * Collects the missing values. ask(label, default) -> Promise<string> is passed in interactive mode.
 * A flag does not trigger a question. An environment variable without a dialog is used as is, and in a dialog
 * becomes a hint (a foreign shell environment may contain PORT and NODE_ENV that you did not intend).
 * Returns { values, typed (typed by hand), defaulted (the default value was used) }.
 */
async function collect({ current, example, flags, env, ask, out, typedBefore = {} }) {
  const values = {};
  const typed = {};
  const defaulted = new Set();
  for (const q of [...SILENT, ...QUESTIONS]) {
    const flagValue = nonEmpty(flags[q.flag]);
    const envValue = nonEmpty(env[q.key]);
    if (nonEmpty(current[q.key])) {
      if (q.fallback || q.optional || flagValue || envValue) out(`${q.key}: already set in .env, leaving as is`);
      continue;
    }
    if (flagValue !== undefined) { values[q.key] = flagValue; out(q.optional ? `${q.key}: from flag` : `${q.key}=${show(flagValue)} (from flag)`); continue; }
    if (q.optional) {
      if (envValue !== undefined && !ask) { values[q.key] = envValue; out(`${q.key}: from environment variable`); } // the string with the password does not reach the output
      else if (ask) { const answer = await ask(q.label, ''); if (answer) { typed[q.key] = answer; values[q.key] = answer; } }
      continue;
    }
    if (!q.fallback) { // silent key: explicit value only
      if (envValue !== undefined) { values[q.key] = envValue; out(`${q.key}=${show(envValue)} (from environment variable)`); }
      continue;
    }
    if (envValue !== undefined && !ask) { values[q.key] = envValue; out(`${q.key}=${show(envValue)} (from environment variable)`); continue; }
    // Default value: typed earlier, from the environment, computed from answers, from .env.example, built-in.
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

/** Key from a config problem message ("PORT: ..."). */
const problemKey = (problem) => /^([A-Z][A-Z0-9_]*):/.exec(problem)?.[1];

/** Wizard checks on top of loadConfig. */
function extraProblems(final, defaulted) {
  const problems = [];
  if (final.NODE_ENV && !NODE_ENVS.includes(final.NODE_ENV)) problems.push(`NODE_ENV: ${NODE_ENVS.join(', ')}`);
  if (final.NODE_ENV === 'production' && defaulted.has('SITE_URL')) {
    problems.push('SITE_URL: for production set the site URL explicitly (--site-url), otherwise CSRF and canonical will point at localhost');
  }
  return problems;
}

/** Write through a temporary file and rename: a failure mid-write will not leave a truncated .env with secrets. */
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
 * Creates or completes .env. Returns { created, written: [keys], secretGenerated }.
 * options: root, flags (from the command line), env, ask (or undefined without a dialog), out (output).
 * Mode 0600 applies on Linux and macOS; on Windows the file inherits the folder permissions.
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
      // Validate the final set with the same rules as the server (no file is read, values only).
      loadConfig({ root, file: null, env: { ...final, SESSION_SECRET: 'x' }, requireSecret: false });
      const extra = extraProblems(final, defaulted);
      if (extra.length) throw new ConfigError(extra);
      break;
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      // The invalid value is in .env itself: the wizard does not edit it, repeated questions are pointless.
      if (err.problems.some((p) => nonEmpty(current[problemKey(p)]) !== undefined)) {
        throw new ConfigError(err.problems.map((p) => (nonEmpty(current[problemKey(p)]) !== undefined ? `${p} (the value is set in .env, fix it there)` : p)));
      }
      if (!ask || attempt >= MAX_ATTEMPTS) throw err;
      out(err.message);
      out('Please enter it again.');
      flags = {}; // the explicit values just turned out to be invalid, ask again
      env = {};
    }
  }
  if (!ask && defaulted.size) {
    out(`Defaults were used without asking: ${[...defaulted].join(', ')}. Set your own with flags (--help) or run the wizard in a terminal.`);
  }

  let secretGenerated = false;
  if (!nonEmpty(current.SESSION_SECRET)) {
    const given = nonEmpty(env.SESSION_SECRET);
    if (given !== undefined) {
      if (given.length < MIN_SECRET_LENGTH) throw new ConfigError([`SESSION_SECRET: at least ${MIN_SECRET_LENGTH} characters`]);
      values.SESSION_SECRET = given; // the value is not printed
    } else {
      values.SESSION_SECRET = randomBytes(32).toString('base64url');
      secretGenerated = true;
    }
  }

  const created = existing === null;
  // In a new file the values from .env.example are only samples: wizard answers replace them.
  // In an existing .env we do not touch what is set (collect already skipped such keys).
  let text = existing ?? exampleText;
  for (const [key, value] of Object.entries(values)) text = setEnvValue(text, key, value, { force: created });
  if (created) {
    // 'wx': do not overwrite an .env that appeared between the check and the write.
    await writeFile(envPath, text, { flag: 'wx', mode: 0o600 });
  } else if (text !== existing) {
    await replaceFile(envPath, text);
  }
  return { created, written: Object.keys(values), secretGenerated };
}
