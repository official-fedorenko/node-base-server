// Project databases: SQLite always, Postgres optional (the adapter was added as a separate step).
import { mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqlite } from './sqlite.js';
import { openPg } from './pg.js';
import { runMigrations } from './migrate.js';

const CORE_MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/**
 * Opens the databases and applies core migrations (prefix core).
 * Returns { sqlite, pg, close }: pg exists only when PG_URL is set (otherwise undefined).
 * A core migration error is rethrown: the server does not start in that case.
 */
export async function openDatabases(config, log, { pgModule } = {}) {
  await mkdir(config.dirs.data, { recursive: true });
  const sqlite = openSqlite(join(config.dirs.data, 'db.sqlite'));
  try {
    const applied = await runMigrations(sqlite, { module: 'core', dir: join(CORE_MIGRATIONS, 'sqlite') });
    if (applied.length) log?.info(`Core migrations applied: ${applied.join(', ')}`);
  } catch (err) {
    await sqlite.close();
    throw err;
  }
  let pg;
  if (config.pgUrl) {
    try {
      pg = await openPg(config.pgUrl, { log, pgModule });
      const applied = await runMigrations(pg, { module: 'core', dir: join(CORE_MIGRATIONS, 'pg') });
      if (applied.length) log?.info(`Core migrations (Postgres) applied: ${applied.join(', ')}`);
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
