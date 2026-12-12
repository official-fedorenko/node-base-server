// Server startup: config, logs, core, signals and crashes. Called from start.js.
import { loadConfig, ConfigError } from './config.js';
import { createLogger } from './core/log.js';
import { createApp } from './core/app.js';
import { openDatabases } from './core/db/index.js';
import { loadModules } from './core/modules.js';
import { readFile } from 'node:fs/promises';

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const log = createLogger({ dir: config.dirs.logs, keepDays: config.logKeepDays, level: config.isProd ? 'info' : 'debug' });
let db;
try {
  db = await openDatabases(config, log);
} catch (err) {
  log.error('Failed to open the database or apply core migrations', err);
  await log.close();
  process.exit(1);
}
const app = createApp({ config, log, db });

try {
  const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  await loadModules(app, { dir: config.dirs.modules, coreVersion: version });
  if (!config.sessionSecret) log.warn('SESSION_SECRET is not set: a publicly known key is used, run node setup.js');
  if (!app.userLoader) log.warn('No user loader (the auth module is not connected): all private routes answer 401');
  await app.initI18n(); // core and module dictionaries; a project dictionary error stops startup
} catch (err) {
  log.error('Failed to load modules', err);
  await db.close();
  await log.close();
  process.exit(1);
}

let stopping = false;
async function stop(reason, code, grace) {
  if (stopping) return;
  stopping = true;
  log.info(`Shutting down: ${reason}`);
  // Safety net for a hung shutdown (grace and hooks together fit in less time).
  const force = setTimeout(() => { console.error('Forced exit: shutdown hung'); process.exit(code || 1); }, 30_000);
  force.unref();
  try {
    await app.close({ grace });
  } catch (err) {
    log.error('Error during shutdown', err);
    code = code || 1;
    await log.close(); // flush the message before exit
  }
  process.exit(code);
}

process.on('SIGINT', () => stop('SIGINT', 0));
process.on('SIGTERM', () => stop('SIGTERM', 0));
// After an unhandled exception the state is unknown: log and stop (the process manager will restart).
process.on('uncaughtException', (err) => { log.error('uncaughtException', err); stop('uncaughtException', 1, 2_000); });
// Unhandled promise rejection: log it, keep running.
process.on('unhandledRejection', (reason) => { log.error('unhandledRejection', reason instanceof Error ? reason : { reason: String(reason) }); });

try {
  const addr = await app.listen();
  log.info(`Server started: ${config.siteUrl} (port ${addr.port}, ${config.nodeEnv})`);
} catch (err) {
  log.error('Failed to start the server', err);
  await db.close();
  await log.close();
  process.exit(1);
}
