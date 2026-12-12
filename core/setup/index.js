// Команды setup.js. Сейчас: мастер установки (без команды). Остальные команды добавляются позже.
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, ConfigError } from '../../config.js';
import { openDatabases } from '../db/index.js';
import { npm as realNpm } from './git.js';
import { existsSync } from 'node:fs';
import { runWizard } from './wizard.js';
import { runModuleSetups, runModuleCommand } from './modules.js';
import { COMMANDS, CommandError } from './commands.js';
import { readFile } from 'node:fs/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLANNED = Object.keys(COMMANDS);

const HELP = `Использование: node setup.js [команда] [флаги]

Без команды запускается мастер установки: создаёт или дополняет .env (заданные значения не
перезаписываются), генерирует секрет сессий и применяет миграции ядра. Повторный запуск безопасен.

Флаги мастера (то же можно передать переменными окружения PORT, SITE_URL, LANGS и т.д.):
  --port, --site-url, --langs, --default-lang, --trust-proxy, --pg-url, --node-env
  --yes, -y    без вопросов: взять значения из флагов, окружения и .env.example
  --help, -h   эта справка

Команды модулей (если модуль установлен): passwd <логин> — сброс пароля (модуль auth).
Для запуска без диалога пароль первого админа и нового пароля берётся из окружения: ADMIN_LOGIN, ADMIN_PASSWORD.
Команды модулей и резервных копий:
  add <https://github.com/владелец/репозиторий[@тег]>   установить модуль (чужой код: нужно подтверждение или --yes)
  install                установить модули из modules.lock (на чистом клоне)
  update [имя]           обновить модули с проверкой совместимости
  remove <имя> [--purge] удалить модуль (данные остаются; --purge удаляет их после отдельного подтверждения)
  list                   список модулей и их состояние
  backup                 копия SQLite в data/backup/ (хранятся последние BACKUP_KEEP)`;

const OPTIONS = {
  port: { type: 'string' },
  'site-url': { type: 'string' },
  langs: { type: 'string' },
  'default-lang': { type: 'string' },
  'trust-proxy': { type: 'string' },
  'pg-url': { type: 'string' },
  'node-env': { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  purge: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

/** Возвращает код выхода процесса. Параметры нужны тестам: root, env, stdin, stdout. */
export async function main(argv, { root = ROOT, env = process.env, stdin = process.stdin, stdout = process.stdout, deps } = {}) {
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
  const command = positionals[0];
  if (command && !/^[a-z][a-z0-9-]*$/.test(command)) {
    out(`Неизвестная команда «${command.slice(0, 40)}».`);
    out('Справка: node setup.js --help');
    return 2;
  }

  const interactive = !flags.yes && !!stdin.isTTY && !!stdout.isTTY;
  let rl;
  let ask;
  let prompt = async () => null; // без диалога вопросов нет: значения берутся из окружения
  if (interactive) {
    rl = createInterface({ input: stdin, output: stdout });
    const closed = new Promise((_, reject) => rl.once('close', () => reject(new Error('Ввод прерван'))));
    closed.catch(() => {}); // отказ учитывается только внутри race
    ask = async (label, def) => (await Promise.race([rl.question(`${label} [${def}]: `), closed])).trim();
    // Ввод пароля без эха: подсказку пишем сами, а то, что печатает readline, подавляем.
    rl.mute = false;
    const origWrite = rl._writeToOutput?.bind(rl);
    if (origWrite) rl._writeToOutput = (str) => { if (!rl.mute) origWrite(str); };
    prompt = async (label, { hidden = false, def } = {}) => {
      const text = def === undefined ? `${label}: ` : `${label} [${def}]: `;
      if (hidden) { stdout.write(text); rl.mute = true; }
      try {
        const raw = await Promise.race([rl.question(hidden ? '' : text), closed]);
        const answer = hidden ? raw.replace(/[\r\n]+$/, '') : raw.trim(); // пароль не обрезаем: в форме входа он тоже не обрезается
        return answer === '' && def !== undefined ? def : answer;
      } finally { if (hidden) { rl.mute = false; stdout.write('\n'); } }
    };
  }

  let db;
  try {
    if (command && !PLANNED.includes(command)) {
      // Команда модуля (например passwd): нужна готовая .env и база.
      const config = loadConfig({ root, env });
      db = await openDatabases(config, { debug() {}, info() {}, warn: out, error: out }, { pgModule: deps?.pgModule });
      const code = await runModuleCommand(command, { config, db, out, prompt, env, flags, args: positionals.slice(1) });
      if (code === null) { out(`Неизвестная команда «${command}» (или нужный модуль не установлен).`); out('Справка: node setup.js --help'); return 2; }
      return code;
    }
    if (command) {
      const config = loadConfig({ root, env, requireSecret: false }); // на чистом клоне .env может не быть
      db = await openDatabases(config, { debug() {}, info() {}, warn: out, error: out }, { pgModule: deps?.pgModule });
      const { version: coreVersion } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      try {
        return await COMMANDS[command]({ config, db, out, prompt, flags, coreVersion, deps }, positionals.slice(1));
      } catch (err) {
        if (!(err instanceof CommandError)) throw err;
        out(err.message);
        return 1;
      }
    }
    const result = await runWizard({ root, flags, env, ask, out });
    out(result.created ? '.env создан.' : result.written.length ? '.env дополнен.' : '.env уже в порядке, не меняю.');
    if (result.secretGenerated) out('Секрет сессий (SESSION_SECRET) сгенерирован и записан в .env.');

    const config = loadConfig({ root, env });
    const log = { debug() {}, info: out, warn: out, error: out };
    if (config.pgUrl && !existsSync(join(root, 'node_modules', 'pg'))) {
      out('Postgres выбран: устанавливаю пакет pg...');
      await (deps?.npm ?? realNpm).add(root, 'pg@8');
    }
    db = await openDatabases(config, log, { pgModule: deps?.pgModule });
    out('База данных готова.');
    const failed = await runModuleSetups({ config, db, out, prompt, env, flags });
    if (failed) { out(`Установка модулей завершилась с ошибками: ${failed}.`); return 1; }
    out();
    out('Готово. Запуск: npm start');
    return 0;
  } catch (err) {
    out(err instanceof ConfigError ? err.message : `Ошибка: ${err.message}`);
    if (!(err instanceof ConfigError) && env.DEBUG) out(err.stack);
    return 1;
  } finally {
    await db?.close();
    rl?.close();
  }
}
