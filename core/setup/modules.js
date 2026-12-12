// Модули в мастере установки: хуки `setup` и команды (`passwd` и т.п.) из манифестов.
// Перед вызовом применяются миграции модуля: хук работает с готовыми таблицами.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readManifests, sortByDependencies } from '../modules.js';
import { runMigrations } from '../db/migrate.js';
import { createPasswordHasher } from '../password.js';

/** Включённые модули (нет записи в таблице modules = включён) в порядке зависимостей. */
async function enabledModules(config, db) {
  const { manifests, errors } = await readManifests(config.dirs.modules);
  const state = new Map((await db.sqlite.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));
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
  if (typeof imported.default !== 'function') throw new Error(`${rel}: нет export default function`);
  return imported.default;
};

function makeCtx({ config, db, out, prompt, env, flags, args = [] }) {
  const hasher = createPasswordHasher();
  return {
    db, config, prompt, env, flags, args, out,
    log: { debug() {}, info: out, warn: out, error: out },
    hashPassword: (p) => hasher.hash(p),
  };
}

/** Вызывает хуки `setup` включённых модулей. Возвращает число ошибок (о них уже сообщено). */
export async function runModuleSetups(opts) {
  const { config, db, out } = opts;
  const { list, errors } = await enabledModules(config, db);
  let failed = errors.length;
  for (const e of errors) out(`Модуль «${e.name}» пропущен: ${e.reason}`);
  for (const mod of list) {
    if (!mod.manifest.setup) continue;
    try {
      await prepare(mod, db);
      await (await loadFn(mod.dir, mod.manifest.setup))(makeCtx(opts));
    } catch (err) {
      failed++;
      out(`Модуль «${mod.manifest.name}»: ${err.message}`);
    }
  }
  return failed;
}

/** Команда модуля. Возвращает код выхода или null, если ни один модуль такой команды не даёт. */
export async function runModuleCommand(command, opts) {
  const { config, db, out } = opts;
  const { list } = await enabledModules(config, db);
  const mod = list.find((m) => m.manifest.commands[command]);
  if (!mod) return null;
  try {
    await prepare(mod, db);
    const code = await (await loadFn(mod.dir, mod.manifest.commands[command]))(makeCtx(opts));
    return Number.isInteger(code) ? code : 0;
  } catch (err) {
    out(`Ошибка: ${err.message}`);
    return 1;
  }
}
