// SQLite backup: VACUUM INTO a new file data/backup/<date-time>.sqlite, the last N copies are kept.
// A copy contains the database only: data/files/ is copied separately, Postgres is covered by pg_dump run manually.
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const FILE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?\.sqlite$/;

export async function backupSqlite({ db, config, now = new Date() }) {
  const dir = join(config.dirs.data, 'backup');
  await mkdir(dir, { recursive: true });
  const base = now.toISOString().slice(0, 19).replace(/:/g, '-');
  let name = `${base}.sqlite`;
  for (let i = 1; await exists(join(dir, name)); i++) name = `${base}-${i}.sqlite`; // two copies within one second
  const file = join(dir, name);
  await db.sqlite.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  // Old copies: names sort like dates, keep the last N (by name, not by file time).
  const all = (await readdir(dir)).filter((f) => FILE_RE.test(f)).sort();
  const removed = all.slice(0, Math.max(0, all.length - config.backupKeep));
  for (const f of removed.filter((f) => f !== name)) await rm(join(dir, f), { force: true });
  return { file, removed };
}

async function exists(p) {
  try { await stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
