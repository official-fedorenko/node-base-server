// Modules in the setup wizard: `setup` hooks and commands (`passwd`, etc.) from manifests.
// Module migrations are applied before the call: the hook works with ready tables.
import { outLog } from '../fsutil.js';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readManifests, readEnabledFlags, sortByDependencies } from '../modules.js';
import { runMigrations } from '../db/migrate.js';
import { createPasswordHasher } from '../password.js';

/** Enabled modules (no row in the modules table = enabled) in dependency order. */
async function enabledModules(config, db) {
  const { manifests, errors } = await readManifests(config.dirs.modules);
  const state = await readEnabledFlags(db.sqlite);
  const names = [...manifests.keys()].filter((n) => state.get(n) !== false);
  const { order } = sortByDependencies(names, (n) => manifests.get(n).manifest.requires);
  return { list: order.map((n) => manifests.get(n)), errors };
}

async function prepare({ manifest, dir }, db) {
  if (manifest.db.includes('sqlite')) await runMigrations(db.sqlite, { module: manifest.name, dir: join(dir, 'migrations', 'sqlite') });
  if (manifest.db.includes('pg') && db.pg) await runMigrations(db.pg, { module: manifest.name, dir: join(dir, 'migrations', 'pg') });
}

const loadFn = async (dir, rel) => {
  const imported = await import(pathToFileURL(join(dir, rel)).href);
  if (typeof imported.default !== 'function') throw new Error(`${rel}: no export default function`);
  return imported.default;
};

function makeCtx({ config, db, out, prompt, env, flags, args = [] }) {
  const hasher = createPasswordHasher();
  return {
    db, config, prompt, env, flags, args, out,
    log: outLog(out),
    hashPassword: (p) => hasher.hash(p),
  };
}

/** Whether any installed module declares this command. Reads manifests only: no database is opened or created. */
export async function hasModuleCommand(config, command) {
  const { manifests } = await readManifests(config.dirs.modules);
  return [...manifests.values()].some((m) => Object.hasOwn(m.manifest.commands, command));
}

/** Calls the `setup` hooks of enabled modules. Returns the number of errors (already reported). */
export async function runModuleSetups(opts) {
  const { config, db, out } = opts;
  const { list, errors } = await enabledModules(config, db);
  let failed = errors.length;
  for (const e of errors) out(`Module "${e.name}" skipped: ${e.reason}`);
  for (const mod of list) {
    if (!mod.manifest.setup) continue;
    try {
      await prepare(mod, db);
      await (await loadFn(mod.dir, mod.manifest.setup))(makeCtx(opts));
    } catch (err) {
      failed++;
      out(`Module "${mod.manifest.name}": ${err.message}`);
    }
  }
  return failed;
}

/** A module command. Returns the exit code, or null if no module provides such a command. */
export async function runModuleCommand(command, opts) {
  const { config, db, out } = opts;
  const { list } = await enabledModules(config, db);
  const mod = list.find((m) => Object.hasOwn(m.manifest.commands, command));
  if (!mod) return null;
  try {
    await prepare(mod, db);
    const code = await (await loadFn(mod.dir, mod.manifest.commands[command]))(makeCtx(opts));
    return Number.isInteger(code) ? code : 0;
  } catch (err) {
    out(`Error: ${err.message}`);
    return 1;
  }
}
