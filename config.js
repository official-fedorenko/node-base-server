// Reading .env and settings. Process environment variables take precedence over the .env file.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installedCodes, RESERVED_CODES } from './core/langs.js';

export class ConfigError extends Error {
  constructor(problems) {
    super('Configuration errors:\n- ' + problems.join('\n- '));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

// Codes that would collide with a reserved first path segment.
const RESERVED_LANGS = RESERVED_CODES; // codes that would shadow served paths (api, css, js, ...)

const ROOT = dirname(fileURLToPath(import.meta.url));

/** Parses .env text into an object. No variable substitution and no multi-line values. */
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
      // Quoted value: everything up to the closing quote; the tail (a comment) is dropped.
      value = value.slice(1, value.indexOf(quote, 1));
    } else {
      // Unquoted: a comment starts at " #".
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
 * Builds the settings. Parameters (for tests and setup.js): root, env (instead of process.env), file (file name; null: do not read).
 * An empty string in the environment counts as "not set".
 * requireSecret: in production an empty SESSION_SECRET is an error (setup.js passes false: there is no secret yet).
 */
export function loadConfig({ root = ROOT, env = process.env, file = '.env', requireSecret = true } = {}) {
  const merged = { ...(file === null ? {} : readEnvFile(join(root, file))) }; // file: null, do not read the file
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') merged[k] = v;

  const problems = [];
  const str = (key, def) => (merged[key] === undefined || merged[key] === '' ? def : merged[key]);
  const int = (key, def, min, max = Number.MAX_SAFE_INTEGER) => {
    const raw = str(key, undefined);
    if (raw === undefined) return def;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) {
      problems.push(`${key}: an integer from ${min} to ${max}, got "${raw}"`);
      return def;
    }
    return n;
  };

  const nodeEnv = str('NODE_ENV', 'development');
  const port = int('PORT', 3000, 0, 65535);

  // With PORT=0 (random port, tests) the default address is not computed: SITE_URL is required.
  let siteUrl = str('SITE_URL', port > 0 ? `http://localhost:${port}` : '');
  if (!siteUrl) {
    problems.push('SITE_URL: with PORT=0 the site address must be set explicitly');
  } else {
    try {
      const u = new URL(siteUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
      siteUrl = u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/$/, ''));
    } catch {
      problems.push(`SITE_URL: an http:// or https:// address is required, got "${siteUrl}"`);
    }
  }

  const envLangs = str('LANGS', 'en').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!envLangs.length || envLangs.some((l) => !/^[a-z]{2,3}$/.test(l)) || new Set(envLangs).size !== envLangs.length) {
    problems.push('LANGS: a comma-separated list of unique language codes, for example lt,en,ru');
  }
  const reserved = envLangs.filter((l) => RESERVED_LANGS.has(l));
  if (reserved.length) problems.push(`LANGS: codes ${reserved.join(', ')} are reserved for service paths`);
  const defaultLang = str('DEFAULT_LANG', envLangs[0] ?? 'en').toLowerCase();
  if (!envLangs.includes(defaultLang)) problems.push(`DEFAULT_LANG: "${defaultLang}" is not in LANGS`);

  // Installed language packs (data/langs, see core/langs.js) are active in addition to LANGS.
  const langs = [...envLangs, ...installedCodes(join(root, 'data', 'langs'), join(root, 'public')).filter((l) => !envLangs.includes(l))];

  const cookieRaw = str('COOKIE_SECURE', '');
  let cookieSecure = null; // null: determined from X-Forwarded-Proto when TRUST_PROXY is set
  if (cookieRaw) {
    if (!['true', 'false'].includes(cookieRaw.toLowerCase())) problems.push('COOKIE_SECURE: true, false or empty');
    else cookieSecure = cookieRaw.toLowerCase() === 'true';
  }

  const sessionSecret = str('SESSION_SECRET', '');
  if (requireSecret && nodeEnv === 'production' && !sessionSecret) {
    problems.push('SESSION_SECRET: production requires a non-empty secret (node setup.js creates it)');
  }

  const pgUrl = str('PG_URL', '');
  if (pgUrl && !/^postgres(?:ql)?:\/\/[^\s]+$/.test(pgUrl)) problems.push('PG_URL: an address like postgres://user:password@host:5432/database or empty');

  const cfg = {
    root,
    nodeEnv,
    isProd: nodeEnv === 'production',
    port,
    host: str('HOST', ''), // empty: all interfaces; behind a proxy 127.0.0.1 is better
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
      langs: join(root, 'data', 'langs'), // installed language packs
      packs: join(root, 'packs'), // language packs shipped with the template
      logs: join(root, 'logs'),
    },
  };

  if (problems.length) throw new ConfigError(problems);
  Object.freeze(cfg.langs);
  Object.freeze(cfg.dirs);
  return Object.freeze(cfg);
}
