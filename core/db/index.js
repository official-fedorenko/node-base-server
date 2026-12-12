// Базы данных проекта: SQLite всегда, Postgres опционально (адаптер добавляется отдельным шагом).
import { mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqlite } from './sqlite.js';
import { openPg } from './pg.js';
import { runMigrations } from './migrate.js';

const CORE_MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/**
 * Открывает базы и применяет миграции ядра (префикс core).
 * Возвращает { sqlite, pg, close }: pg есть только при заданном PG_URL (иначе undefined).
 * Ошибка миграции ядра пробрасывается: сервер в этом случае не запускается.
 */
export async function openDatabases(config, log, { pgModule } = {}) {
  await mkdir(config.dirs.data, { recursive: true });
  const sqlite = openSqlite(join(config.dirs.data, 'db.sqlite'));
  try {
    const applied = await runMigrations(sqlite, { module: 'core', dir: join(CORE_MIGRATIONS, 'sqlite') });
    if (applied.length) log?.info(`Миграции ядра применены: ${applied.join(', ')}`);
  } catch (err) {
    await sqlite.close();
    throw err;
  }
  let pg;
  if (config.pgUrl) {
    try {
      pg = await openPg(config.pgUrl, { log, pgModule });
      const applied = await runMigrations(pg, { module: 'core', dir: join(CORE_MIGRATIONS, 'pg') });
      if (applied.length) log?.info(`Миграции ядра (Postgres) применены: ${applied.join(', ')}`);
    } catch (err) {
      await pg?.close().catch(() => {});
      await sqlite.close();
      throw err;
    }
  }
  return {
    sqlite,
    pg,
    async close() { await Promise.allSettled([sqlite.close(), pg?.close()]); },
  };
}

export { openSqlite, runMigrations };
