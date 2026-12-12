// Резервная копия SQLite: VACUUM INTO в новый файл data/backup/<дата-время>.sqlite, хранятся последние N копий.
// Копия содержит только базу: data/files/ копируется отдельно, Postgres покрывается pg_dump вручную.
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const FILE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?\.sqlite$/;

export async function backupSqlite({ db, config, now = new Date() }) {
  const dir = join(config.dirs.data, 'backup');
  await mkdir(dir, { recursive: true });
  const base = now.toISOString().slice(0, 19).replace(/:/g, '-');
  let name = `${base}.sqlite`;
  for (let i = 1; await exists(join(dir, name)); i++) name = `${base}-${i}.sqlite`; // две копии в одну секунду
  const file = join(dir, name);
  await db.sqlite.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  // Старые копии: имена сортируются как даты, оставляем последние N (по имени, а не по времени файла).
  const all = (await readdir(dir)).filter((f) => FILE_RE.test(f)).sort();
  const removed = all.slice(0, Math.max(0, all.length - config.backupKeep));
  for (const f of removed.filter((f) => f !== name)) await rm(join(dir, f), { force: true });
  return { file, removed };
}

async function exists(p) {
  try { await stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
