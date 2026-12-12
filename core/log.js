// Логи: консоль и файл logs/ГГГГ-ММ-ДД.log (по дням), удаление файлов старше keepDays.
// Имя файла и граница очистки считаются по ЛОКАЛЬНОЙ дате, метка времени в строке в UTC (ISO).
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.log$/;

// Управляющие символы (в том числе \n, \r, \x1b, NEL) и разделители строк U+2028/U+2029
// заменяются видимой записью, чтобы нельзя было подделать строку лога или управлять терминалом.
const UNSAFE = new RegExp('[\\x00-\\x1f\\x7f-\\x9f' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
const escapeChar = (c) => {
  const code = c.charCodeAt(0);
  return code < 256 ? '\\x' + code.toString(16).padStart(2, '0') : '\\u' + code.toString(16).padStart(4, '0');
};
const sanitize = (s) => s.replace(UNSAFE, escapeChar);

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function serialize(value) {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack, code: value.code };
  return value;
}

/** Одна строка на запись. */
export function formatLine(date, level, message, meta) {
  let line = `${date.toISOString()} ${level.toUpperCase().padEnd(5)} ${sanitize(String(message))}`;
  if (meta !== undefined) {
    let json;
    try {
      json = JSON.stringify(meta, (_k, v) => serialize(v));
    } catch {
      json = '"[не сериализуется]"';
    }
    line += ' ' + sanitize(json ?? 'null'); // JSON.stringify(функции) даёт undefined
  }
  return line;
}

/**
 * createLogger({ dir, keepDays, level, console, now })
 * dir не задан: пишем только в консоль (для тестов). now: функция времени (для тестов).
 */
export function createLogger({ dir, keepDays = 14, level = 'info', console: toConsole = true, now = () => new Date() } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  let stream = null;
  let streamDay = null;
  const closing = new Set(); // потоки прошлых дней, которые ещё сбрасывают буфер
  let closed = false;
  const warn = (text) => process.stderr.write(`Логи: ${text}\n`);

  // Ошибка создания папки не должна ронять сервер: пишем в консоль, дальше работает только она.
  let ready = dir
    ? mkdir(dir, { recursive: true }).catch((err) => { warn(`не удалось создать ${dir}: ${err.message}`); })
    : Promise.resolve();

  async function cleanup() {
    if (!dir) return;
    const limit = new Date(now());
    limit.setHours(0, 0, 0, 0);
    limit.setDate(limit.getDate() - keepDays);
    let names;
    try { names = await readdir(dir); } catch { return; }
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue; // чужие файлы не трогаем
      if (new Date(+m[1], +m[2] - 1, +m[3]) < limit) await unlink(join(dir, name)).catch(() => {});
    }
  }

  function endStream(s) {
    const done = new Promise((resolve) => s.end(resolve));
    closing.add(done);
    done.then(() => closing.delete(done));
    return done;
  }

  function fileStream(date) {
    const day = dayOf(date);
    if (stream && streamDay === day) return stream;
    if (stream) endStream(stream);
    streamDay = day;
    const s = createWriteStream(join(dir, `${day}.log`), { flags: 'a' });
    s.on('error', (err) => { // логи не должны ронять сервер
      warn(`не удалось записать: ${err.message}`);
      if (stream === s) stream = null;
    });
    stream = s;
    cleanup(); // новый день: чистим старые файлы (без ожидания)
    return s;
  }

  function write(lvl, message, meta) {
    if (LEVELS[lvl] < min || closed) return;
    const date = now();
    const line = formatLine(date, lvl, message, meta);
    if (toConsole) (lvl === 'error' || lvl === 'warn' ? process.stderr : process.stdout).write(line + '\n');
    if (dir) {
      ready = ready.then(() => { fileStream(date)?.write(line + '\n'); }).catch(() => {});
    }
  }

  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
    cleanup,
    /** Новые записи не принимаются, принятые до вызова дописываются, файлы закрываются. */
    async close() {
      closed = true;
      await ready;
      if (stream) { endStream(stream); stream = null; }
      await Promise.all([...closing]);
    },
  };
}
