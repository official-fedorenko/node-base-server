// One installer at a time: add, update, remove, install and pkg install (CLI) and the admin "Updates" install all change
// modules/, modules.lock and the database, so they take this lock file in data/. A lock older than staleMs is taken over
// (a crashed run); the message says which file to delete if the lock is stuck for another reason.
import { open, rm, stat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CommandError } from './commands.js';

export const LOCK_NAME = '.install.lock';

/** Takes the lock and returns an async release function. Throws CommandError when another installation is running. */
export async function acquireInstallLock(config, { staleMs = 15 * 60 * 1000 } = {}) {
  await mkdir(config.dirs.data, { recursive: true });
  const file = join(config.dirs.data, LOCK_NAME);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fh = await open(file, 'wx');
      try { await fh.writeFile(`${process.pid} ${new Date().toISOString()}\n`); } finally { await fh.close(); }
      return () => rm(file, { force: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age;
      try { age = Date.now() - (await stat(file)).mtimeMs; } catch { continue; } // it vanished meanwhile: try again
      if (age > staleMs) { await rm(file, { force: true }); continue; }
      throw new CommandError(`Another installation or update is running (${LOCK_NAME} in the data folder). If none is, delete that file.`);
    }
  }
  throw new CommandError('The installation lock could not be taken, try again.');
}
