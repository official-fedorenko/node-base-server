// Запуск сервера: конфиг, логи, ядро, сигналы и аварии. Вызывается из start.js.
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
  log.error('Не удалось открыть базу данных или применить миграции ядра', err);
  await log.close();
  process.exit(1);
}
const app = createApp({ config, log, db });

try {
  const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  await loadModules(app, { dir: config.dirs.modules, coreVersion: version });
  if (!config.sessionSecret) log.warn('SESSION_SECRET не задан: используется общеизвестный ключ, запустите node setup.js');
  if (!app.userLoader) log.warn('Нет загрузчика пользователей (модуль auth не подключён): все закрытые маршруты отвечают 401');
  await app.initI18n(); // словари ядра и модулей; ошибка словаря проекта останавливает запуск
} catch (err) {
  log.error('Не удалось загрузить модули', err);
  await db.close();
  await log.close();
  process.exit(1);
}

let stopping = false;
async function stop(reason, code, grace) {
  if (stopping) return;
  stopping = true;
  log.info(`Остановка: ${reason}`);
  // Страховка на случай зависшего завершения (grace и хуки вместе укладываются в меньшее время).
  const force = setTimeout(() => { console.error('Принудительное завершение: остановка зависла'); process.exit(code || 1); }, 30_000);
  force.unref();
  try {
    await app.close({ grace });
  } catch (err) {
    log.error('Ошибка при остановке', err);
    code = code || 1;
    await log.close(); // записать сообщение до выхода
  }
  process.exit(code);
}

process.on('SIGINT', () => stop('SIGINT', 0));
process.on('SIGTERM', () => stop('SIGTERM', 0));
// После необработанного исключения состояние неизвестно: логируем и останавливаемся (процесс-менеджер перезапустит).
process.on('uncaughtException', (err) => { log.error('uncaughtException', err); stop('uncaughtException', 1, 2_000); });
// Необработанный отказ промиса: логируем, работу не прерываем.
process.on('unhandledRejection', (reason) => { log.error('unhandledRejection', reason instanceof Error ? reason : { reason: String(reason) }); });

try {
  const addr = await app.listen();
  log.info(`Сервер запущен: ${config.siteUrl} (порт ${addr.port}, ${config.nodeEnv})`);
} catch (err) {
  log.error('Не удалось запустить сервер', err);
  await db.close();
  await log.close();
  process.exit(1);
}
