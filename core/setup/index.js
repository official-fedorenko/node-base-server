// Команды setup.js. Сейчас: мастер установки (без команды). Остальные команды добавляются позже.
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, ConfigError } from '../../config.js';
import { openDatabases } from '../db/index.js';
import { runWizard } from './wizard.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLANNED = ['install', 'add', 'list', 'remove', 'update', 'backup', 'passwd'];

const HELP = `Использование: node setup.js [команда] [флаги]

Без команды запускается мастер установки: создаёт или дополняет .env (заданные значения не
перезаписываются), генерирует секрет сессий и применяет миграции ядра. Повторный запуск безопасен.

Флаги мастера (то же можно передать переменными окружения PORT, SITE_URL, LANGS и т.д.):
  --port, --site-url, --langs, --default-lang, --trust-proxy, --node-env
  --yes, -y    без вопросов: взять значения из флагов, окружения и .env.example
  --help, -h   эта справка

Команды (пока не реализованы): ${PLANNED.join(', ')}`;

const OPTIONS = {
  port: { type: 'string' },
  'site-url': { type: 'string' },
  langs: { type: 'string' },
  'default-lang': { type: 'string' },
  'trust-proxy': { type: 'string' },
  'node-env': { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  help: { type: 'boolean', short: 'h' },
};

/** Возвращает код выхода процесса. Параметры нужны тестам: root, env, stdin, stdout. */
export async function main(argv, { root = ROOT, env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  const out = (line = '') => { stdout.write(line + '\n'); };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    out(err.message);
    out('Справка: node setup.js --help');
    return 2;
  }
  const { values: flags, positionals } = parsed;
  if (flags.help) { out(HELP); return 0; }
  if (positionals.length) {
    out(PLANNED.includes(positionals[0]) ? `Команда «${positionals[0]}» пока не реализована.` : `Неизвестная команда «${positionals[0]}».`);
    out('Справка: node setup.js --help');
    return 2;
  }

  const interactive = !flags.yes && !!stdin.isTTY && !!stdout.isTTY;
  let rl;
  let ask;
  if (interactive) {
    rl = createInterface({ input: stdin, output: stdout });
    const closed = new Promise((_, reject) => rl.once('close', () => reject(new Error('Ввод прерван'))));
    closed.catch(() => {}); // отказ учитывается только внутри race
    ask = async (label, def) => (await Promise.race([rl.question(`${label} [${def}]: `), closed])).trim();
  }

  try {
    const result = await runWizard({ root, flags, env, ask, out });
    out(result.created ? '.env создан.' : result.written.length ? '.env дополнен.' : '.env уже в порядке, не меняю.');
    if (result.secretGenerated) out('Секрет сессий (SESSION_SECRET) сгенерирован и записан в .env.');

    const config = loadConfig({ root, env });
    const log = { debug() {}, info: out, warn: out, error: out };
    const db = await openDatabases(config, log);
    await db.close();
    out('База данных готова.');
    out();
    out('Готово. Запуск: npm start');
    return 0;
  } catch (err) {
    out(err instanceof ConfigError ? err.message : `Ошибка: ${err.message}`);
    if (!(err instanceof ConfigError) && env.DEBUG) out(err.stack);
    return 1;
  } finally {
    rl?.close();
  }
}
