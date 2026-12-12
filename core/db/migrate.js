// Раннер миграций: нумерованные SQL-файлы 001_имя.sql, применяются по возрастанию номеров.
// Таблицу версий раннер создаёт сам в каждой базе отдельно, записи с префиксом модуля.
//
// Правила для SQL-файлов (каждый выполняется внутри транзакции):
// - нельзя PRAGMA foreign_keys (внутри транзакции молча не действует) и VACUUM;
// - при перестройке таблицы с внешними ключами начните файл с PRAGMA defer_foreign_keys = ON;
// - миграция с номером меньше уже применённых, появившаяся позже (слияние веток), тоже применится.
// Контрольных сумм нет: правка уже применённой миграции не замечается, меняйте схему новым файлом.
// Для Postgres при добавлении адаптера вместо BEGIN IMMEDIATE нужен pg_advisory_xact_lock.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const PG_LOCK_KEY = 7_312_845_001; // произвольное число-ключ блокировки миграций
const FILE_RE = /^(\d{3,6})_[a-z0-9][a-z0-9_-]*\.sql$/i;
const MODULE_RE = /^[a-z][a-z0-9-]*$/;

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  module TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  applied_at BIGINT NOT NULL,
  PRIMARY KEY (module, version)
)`;

export class MigrationError extends Error {
  constructor(module, file, cause) {
    super(`Миграция ${module}/${file}: ${cause?.message ?? cause}`, { cause });
    this.name = 'MigrationError';
    this.module = module;
    this.file = file;
  }
}

/** Список миграций папки: [{ version, name, file }], отсортирован. Папки нет — пустой список. */
export async function listMigrations(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  }
  const list = [];
  for (const file of names.sort()) {
    const m = FILE_RE.exec(file);
    if (!m) {
      if (file.toLowerCase().endsWith('.sql')) throw new Error(`Файл миграции «${file}» не по шаблону 001_имя.sql`);
      continue; // посторонние файлы пропускаем
    }
    const version = Number(m[1]);
    if (list.some((x) => x.version === version)) throw new Error(`Два файла миграции с номером ${version} в ${dir}`);
    list.push({ version, name: file, file });
  }
  return list.sort((a, b) => a.version - b.version);
}

/**
 * Применяет новые миграции модуля к базе. Каждая миграция и запись о ней идут в одной транзакции.
 * Возвращает список применённых имён. При ошибке бросает MigrationError, предыдущие миграции остаются.
 */
export async function runMigrations(db, { module, dir }) {
  if (!MODULE_RE.test(module)) throw new Error(`Плохое имя модуля для миграций: «${module}»`);
  const pg = db.dialect === 'pg';
  const ph = (n) => (pg ? `$${n}` : '?');
  // Postgres: несколько процессов могут мигрировать одновременно, транзакционная консультативная блокировка их выстраивает.
  // Долгая миграция (индекс, перенос данных) не должна упасть по общему statement_timeout пула.
  const lock = async (tx) => { if (!pg) return; await tx.run(`SELECT pg_advisory_xact_lock(${PG_LOCK_KEY})`); await tx.exec('SET LOCAL statement_timeout = 0'); };
  if (pg) await db.tx(async (tx) => { await lock(tx); await tx.exec(CREATE_TABLE); });
  else await db.exec(CREATE_TABLE);
  const done = new Set((await db.all(`SELECT version FROM schema_migrations WHERE module = ${ph(1)}`, [module])).map((r) => Number(r.version)));
  const applied = [];
  for (const m of await listMigrations(dir)) {
    if (done.has(m.version)) continue;
    const sql = await readFile(join(dir, m.file), 'utf8');
    try {
      const ran = await db.tx(async (tx) => {
        await lock(tx);
        // Другой процесс мог применить эту миграцию, пока мы читали список: перепроверяем под блокировкой записи.
        const exists = await tx.get(`SELECT 1 AS x FROM schema_migrations WHERE module = ${ph(1)} AND version = ${ph(2)}`, [module, m.version]);
        if (exists) return false;
        await tx.exec(sql);
        await tx.run(
          `INSERT INTO schema_migrations (module, version, name, applied_at) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)})`,
          [module, m.version, m.name, Date.now()],
        );
        return true;
      });
      if (!ran) continue;
    } catch (err) {
      throw new MigrationError(module, m.file, err);
    }
    applied.push(m.name);
  }
  return applied;
}
