// Module loader: manifests, dependencies, order, migrations, route registration.
// A module that fails to load is skipped (with a log entry), together with the modules that depend on it.
// A core migration error is not handled here: it stops the server earlier.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { satisfies, validateRange, parseVersion, coreRelease } from './semver.js';
import { runMigrations } from './db/migrate.js';

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
// npm package versions: only ranges like ^1.2.3, >=1 <2, 1.x. Sources (git, URL, file:, aliases) are forbidden.
// A digit or * is required: "latest" and "next" are floating versions.
const NPM_RANGE_RE = /^(?=.*[0-9*])[0-9A-Za-z.^~<>=*|\s-]{1,100}$/;
const KEYS = new Set(['name', 'version', 'core', 'db', 'requires', 'npm', 'entry', 'setup', 'commands']);
const MAX_MANIFEST_BYTES = 100 * 1024;
const REGISTER_TIMEOUT_MS = 30_000; // how long we wait for one module to load (import and register)

export class ManifestError extends Error {
  constructor(problems) {
    super('Module manifest: ' + problems.join('; '));
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A path inside the module folder: relative, without "..", without a drive and without backslashes. */
function isSafeModulePath(p) {
  if (typeof p !== 'string' || !p || p.length > 200 || isAbsolute(p) || /[\\:\0]/.test(p)) return false;
  const parts = p.split('/');
  return parts.every((s) => s && s !== '.' && s !== '..') && /\.m?js$/.test(p);
}

/** Checks the contents of module.json and returns a normalized (frozen) manifest. */
export function validateManifest(raw, folder) {
  if (!isPlainObject(raw)) throw new ManifestError(['module.json must be an object']);
  const problems = [];
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) problems.push(`unknown field "${key}"`);

  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) problems.push('name: lowercase Latin letters and hyphens');
  else if (raw.name !== folder) problems.push(`name "${raw.name}" does not match the folder "${folder}"`);
  else if (/^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(raw.name)) problems.push(`name "${raw.name}": the name is reserved in Windows`);

  try { parseVersion(raw.version); } catch (e) { problems.push(`version: ${e.message}`); }
  try { validateRange(raw.core); } catch (e) { problems.push(`core: ${e.message}`); }

  const db = raw.db ?? ['sqlite'];
  if (!Array.isArray(db) || !db.length || db.some((d) => d !== 'sqlite' && d !== 'pg') || new Set(db).size !== db.length) {
    problems.push('db: an array of "sqlite" and/or "pg"');
  }

  const requires = raw.requires ?? {};
  if (!isPlainObject(requires)) problems.push('requires: an object "module: range"');
  else {
    for (const [dep, range] of Object.entries(requires)) {
      if (!NAME_RE.test(dep)) problems.push(`requires: bad name "${dep}"`);
      else if (dep === raw.name) problems.push('requires: a module cannot require itself');
      try { validateRange(range); } catch (e) { problems.push(`requires.${dep}: ${e.message}`); }
    }
  }

  const npm = raw.npm ?? {};
  if (!isPlainObject(npm)) problems.push('npm: an object "package: range"');
  else {
    for (const [pkg, range] of Object.entries(npm)) {
      if (!NPM_NAME_RE.test(pkg) || pkg.length > 214) problems.push(`npm: bad package name "${pkg.slice(0, 50)}"`);
      if (typeof range !== 'string' || !NPM_RANGE_RE.test(range) || range.trim().startsWith('-')) {
        problems.push(`npm.${pkg.slice(0, 50)}: only a version range is allowed (not git, not a URL, not file:)`);
      }
    }
  }

  const entry = raw.entry ?? 'index.js';
  if (!isSafeModulePath(entry)) problems.push('entry: a relative path to a .js file inside the module folder');
  if (raw.setup !== undefined && !isSafeModulePath(raw.setup)) problems.push('setup: a relative path to a .js file inside the module folder');

  const commands = raw.commands ?? {};
  if (!isPlainObject(commands)) problems.push('commands: an object "command: path"');
  else {
    for (const [cmd, path] of Object.entries(commands)) {
      if (!NAME_RE.test(cmd)) problems.push(`commands: bad name "${cmd}"`);
      if (!isSafeModulePath(path)) problems.push(`commands.${cmd}: a relative path to a .js file inside the module folder`);
    }
  }

  if (problems.length) throw new ManifestError(problems);
  return Object.freeze({
    name: raw.name,
    version: raw.version,
    core: raw.core,
    db: Object.freeze([...db]),
    requires: Object.freeze({ ...requires }),
    npm: Object.freeze({ ...npm }),
    entry,
    setup: raw.setup,
    commands: Object.freeze({ ...commands }),
  });
}

/**
 * Reads the manifests of all modules in a folder. Returns { manifests: Map(name -> {manifest, dir}), errors: [{name, reason}] }.
 * Folders with invalid names or a bad manifest go to errors; the rest keep loading.
 */
/**
 * Reads and parses <dir>/module.json (size limit, BOM, clear messages). Returns the raw object, not yet validated.
 * missing / invalid: message overrides for callers that read a manifest from somewhere other than modules/.
 */
export async function readManifestJson(dir, { missing = 'module.json file is missing', invalid = (e) => `invalid JSON: ${e.message}` } = {}) {
  const file = join(dir, 'module.json');
  try {
    if ((await stat(file)).size > MAX_MANIFEST_BYTES) throw new ManifestError(['module.json is too large']);
    return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch (e) {
    throw e instanceof ManifestError ? e : new ManifestError([e.code === 'ENOENT' ? missing : invalid(e)]);
  }
}

/** Map name -> enabled (boolean) from the modules table; a module that has no row is absent from the map. */
export async function readEnabledFlags(sqlite) {
  return new Map((await sqlite.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));
}

export async function readManifests(modulesDir) {
  const manifests = new Map();
  const errors = [];
  let entries;
  try {
    entries = await readdir(modulesDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { manifests, errors };
    throw err;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const name = entry.name;
    if (!NAME_RE.test(name)) { errors.push({ name, reason: 'invalid module folder name' }); continue; }
    const dir = join(modulesDir, name);
    try {
      const raw = await readManifestJson(dir);
      manifests.set(name, { manifest: validateManifest(raw, name), dir });
    } catch (err) {
      errors.push({ name, reason: err instanceof ManifestError ? err.message : String(err.message ?? err) });
    }
  }
  return { manifests, errors };
}

/** Adds the discovered modules to the modules table (enabled by default) and updates the version. */
async function syncModulesTable(sqlite, manifests) {
  await sqlite.tx(async (tx) => {
    const rows = new Map((await tx.all('SELECT name, version FROM modules')).map((r) => [r.name, r.version]));
    const now = Date.now();
    for (const { manifest } of manifests.values()) {
      if (!rows.has(manifest.name)) {
        await tx.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?)', [manifest.name, manifest.version, now]);
      } else if (rows.get(manifest.name) !== manifest.version) {
        await tx.run('UPDATE modules SET version = ?, updated_at = ? WHERE name = ?', [manifest.version, now, manifest.name]);
      }
    }
  });
}

/** Load order: dependencies before dependents, alphabetical on ties. Returns { order, cyclic }. */
export function sortByDependencies(names, requiresOf) {
  const pending = new Set(names);
  const order = [];
  while (pending.size) {
    const ready = [...pending].filter((n) => Object.keys(requiresOf(n)).every((d) => !pending.has(d))).sort();
    if (!ready.length) return { order, cyclic: [...pending].sort() };
    for (const n of ready) { order.push(n); pending.delete(n); }
  }
  return { order, cyclic: [] };
}

/**
 * Loads modules. app: the core object (router, db, log, ...), coreVersion: the core version.
 * For each module: checks, migrations, register(app) with a temporary route list, and commit.
 * register() and commit() run in one try with a timeout: any error or hang skips the module.
 * The module gets an app whose router has no commit, and setUserLoader and onShutdown are deferred
 * and applied to the real app only after a successful load. Subscriptions to app.events cannot
 * be rolled back: a module must make them at the end of register(), when failures are no longer possible.
 * The result fills app.modules (the same object): { loaded: [names], skipped: [{name, reason}], manifests }.
 */
export async function loadModules(app, { dir, coreVersion, registerTimeout = REGISTER_TIMEOUT_MS }) {
  const { log } = app;
  coreVersion = coreRelease(coreVersion); // "0.2.0-beta" is compared as 0.2.0; garbage fails here with a clear message
  const sqlite = app.db?.sqlite;
  if (!sqlite) throw new Error('loadModules: a SQLite database is required (app.db.sqlite)');

  const { manifests, errors } = await readManifests(dir);
  const skipped = errors.map((e) => ({ ...e }));
  for (const e of errors) log.error(`Module "${e.name}" skipped: ${e.reason}`);

  await syncModulesTable(sqlite, manifests);
  const enabled = await readEnabledFlags(sqlite);

  const candidates = [];
  for (const name of manifests.keys()) {
    if (enabled.get(name)) candidates.push(name);
    else { log.info(`Module "${name}" is disabled`); skipped.push({ name, reason: 'disabled' }); }
  }

  const { order, cyclic } = sortByDependencies(candidates, (n) => manifests.get(n).manifest.requires);
  for (const name of cyclic) {
    skipped.push({ name, reason: 'circular dependency' });
    log.error(`Module "${name}" skipped: circular dependency (${cyclic.join(', ')})`);
  }

  const loaded = [];
  const skip = (name, reason) => {
    skipped.push({ name, reason });
    log.error(`Module "${name}" skipped: ${reason}`);
  };

  for (const name of order) {
    const { manifest, dir: moduleDir } = manifests.get(name);

    if (!satisfies(coreVersion, manifest.core)) { skip(name, `requires core ${manifest.core}, but the version is ${coreVersion}`); continue; }

    const missing = Object.entries(manifest.requires).find(([dep, range]) => {
      const depManifest = manifests.get(dep)?.manifest;
      return !loaded.includes(dep) || !satisfies(depManifest.version, range);
    });
    if (missing) {
      const [dep, range] = missing;
      const info = manifests.get(dep);
      const why = !info ? 'not installed' : !loaded.includes(dep) ? 'not loaded (disabled or skipped)' : `version ${info.manifest.version} does not fit`;
      skip(name, `requires "${dep}" ${range}: ${why}`);
      continue;
    }

    const useSqlite = manifest.db.includes('sqlite');
    const usePg = manifest.db.includes('pg');
    if (usePg && !useSqlite && !app.db.pg) { skip(name, 'requires Postgres, which is not connected'); continue; }

    try {
      if (useSqlite) await runMigrations(sqlite, { module: name, dir: join(moduleDir, 'migrations', 'sqlite') });
      if (usePg && app.db.pg) await runMigrations(app.db.pg, { module: name, dir: join(moduleDir, 'migrations', 'pg') });

      const entryPath = join(moduleDir, manifest.entry);
      const scoped = app.router.scoped();
      let settled = false; // register() completed successfully
      let abandoned = false; // loading failed or did not finish in time
      const deferred = [];
      const later = (fn) => (...args) => {
        if (abandoned) throw new Error(`Module "${name}" is not loaded: the call is not allowed`);
        if (settled) return fn(...args);
        deferred.push(() => fn(...args));
      };
      const moduleApp = Object.create(app, {
        router: { value: scoped.router, enumerable: true },
        moduleName: { value: name, enumerable: true },
        setUserLoader: { value: later(app.setUserLoader), enumerable: true },
        onShutdown: { value: later(app.onShutdown), enumerable: true },
      });
      let timer;
      try {
        await Promise.race([
          (async () => {
            const imported = await import(pathToFileURL(entryPath).href);
            if (typeof imported.default !== 'function') throw new Error(`${manifest.entry}: no export default function register(app)`);
            await imported.default(moduleApp);
            scoped.commit();
          })(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`register() did not finish within ${registerTimeout / 1000} s`)), registerTimeout);
          }),
        ]);
        settled = true;
        for (const effect of deferred) effect();
      } catch (err) {
        abandoned = true;
        scoped.abandon();
        throw err;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      skip(name, err?.message ?? String(err));
      if (err?.stack) log.debug(`Module "${name}": ${err.stack}`);
      continue;
    }
    loaded.push(name);
    log.info(`Module "${name}" ${manifest.version} loaded`);
  }

  app.modules ??= {};
  Object.assign(app.modules, { loaded, skipped, manifests: new Map([...manifests].map(([n, v]) => [n, v.manifest])) });
  return app.modules;
}

/**
 * Enables or disables a module in the modules table (takes effect after a restart).
 * You cannot disable a module that other enabled modules depend on,
 * or enable a module whose dependencies are missing or disabled.
 */
export async function setModuleEnabled(sqlite, manifests, name, enabled) {
  if (!manifests.has(name)) throw new Error(`Module "${name}" is not installed`);
  await sqlite.tx(async (tx) => {
    const state = new Map((await tx.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));
    const isOn = (n) => state.get(n) !== false; // no record = will be enabled by default
    if (enabled) {
      const off = Object.keys(manifests.get(name).requires).filter((d) => !manifests.has(d) || !isOn(d));
      if (off.length) throw new Error(`Enable the dependencies first: ${off.join(', ')}`);
    } else {
      const users = [...manifests.values()].filter((m) => m.name !== name && isOn(m.name) && name in m.requires).map((m) => m.name);
      if (users.length) throw new Error(`Cannot disable "${name}": ${users.join(', ')} depend on it`);
    }
    await tx.run(
      `INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      [name, enabled ? 1 : 0, manifests.get(name).version, Date.now()],
    );
  });
}
