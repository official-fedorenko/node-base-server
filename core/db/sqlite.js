// Адаптер SQLite (встроенный node:sqlite) с асинхронным интерфейсом.
// Соединение одно, поэтому ВСЕ операции идут через одну очередь: пока идёт транзакция,
// запросы вне её ждут. Внутри db.tx нельзя вызывать db.* и ждать сторонние операции (сеть, диск).
//
// Особенности node:sqlite, о которых надо помнить:
// - драйвер синхронный: busy_timeout блокирует весь event loop на время ожидания (до busyTimeout мс);
// - строки результата приходят без прототипа (методов Object.prototype у них нет);
// - INTEGER больше 2^53 прочитать нельзя (ERR_OUT_OF_RANGE): для id и счётчиков это безопасно;
// - run().lastId осмыслен только после INSERT (после UPDATE и DELETE там значение прошлой вставки).
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';

const STATEMENT_CACHE_MAX = 200;
const inTx = new AsyncLocalStorage();

// Допустимые параметры: null, число, bigint, строка, Buffer/Uint8Array; boolean превращается в 1 и 0.
// undefined, Date и объекты отклоняются: иначе они молча стали бы NULL (потеря данных).
const toParams = (params) => {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw new TypeError('Параметры запроса должны быть массивом');
  return params.map((p, i) => {
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (p === null || ['number', 'bigint', 'string'].includes(typeof p) || p instanceof Uint8Array) return p;
    throw new TypeError(`Параметр ${i + 1}: недопустимый тип ${p === undefined ? 'undefined' : p instanceof Date ? 'Date (передайте число или строку)' : typeof p}`);
  });
};

/**
 * openSqlite(path, { busyTimeout }) -> db
 * db: { dialect, run, get, all, exec, tx, close }
 * Диалект SQL не переписывается: плейсхолдеры «?».
 */
export function openSqlite(path, { busyTimeout = 5000 } = {}) {
  const raw = new DatabaseSync(path);
  // busy_timeout первым: иначе при живом писателе (второй процесс) journal_mode падает сразу, без ожидания.
  raw.exec(`PRAGMA busy_timeout = ${Number(busyTimeout) | 0}`);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('PRAGMA synchronous = NORMAL'); // с WAL безопасно и заметно быстрее FULL

  const cache = new Map();
  const prepare = (sql) => {
    let st = cache.get(sql);
    if (!st) {
      if (cache.size >= STATEMENT_CACHE_MAX) cache.delete(cache.keys().next().value);
      st = raw.prepare(sql);
      cache.set(sql, st);
    }
    return st;
  };

  // Синхронные операции над соединением: их используют и очередь, и объект tx.
  const ops = {
    run(sql, params) {
      const r = prepare(sql).run(...toParams(params));
      return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
    },
    get: (sql, params) => prepare(sql).get(...toParams(params)),
    all: (sql, params) => prepare(sql).all(...toParams(params)),
    exec: (sql) => { raw.exec(sql); },
  };

  let tail = Promise.resolve();
  let closed = false;
  const enqueue = (fn) => {
    if (closed) return Promise.reject(new Error('База данных закрыта'));
    if (inTx.getStore()?.active) { // контекст живёт и в таймерах, созданных внутри tx: смотрим на флаг, а не на наличие
      return Promise.reject(new Error('Вызов db.* внутри db.tx: используйте объект tx, иначе очередь зависнет'));
    }
    const result = tail.then(fn);
    tail = result.catch(() => {}); // ошибка одной операции не ломает очередь
    return result;
  };

  const db = {
    dialect: 'sqlite',
    run: (sql, params) => enqueue(() => ops.run(sql, params)),
    get: (sql, params) => enqueue(() => ops.get(sql, params)),
    all: (sql, params) => enqueue(() => ops.all(sql, params)),
    /** Несколько операторов за раз (миграции). */
    exec: (sql) => enqueue(() => ops.exec(sql)),

    /** Транзакция: BEGIN IMMEDIATE, коммит при нормальном завершении колбэка, откат при исключении. */
    tx: (fn) => enqueue(async () => {
      ops.exec('BEGIN IMMEDIATE');
      let finished = false;
      const ctx = { active: true };
      const guard = () => { if (finished) throw new Error('Объект tx использован после завершения транзакции'); };
      const tx = {
        dialect: 'sqlite',
        run: (sql, params) => { guard(); return ops.run(sql, params); },
        get: (sql, params) => { guard(); return ops.get(sql, params); },
        all: (sql, params) => { guard(); return ops.all(sql, params); },
        exec: (sql) => { guard(); ops.exec(sql); },
      };
      try {
        const result = await inTx.run(ctx, () => fn(tx));
        finished = true;
        ctx.active = false;
        ops.exec('COMMIT');
        return result;
      } catch (err) {
        finished = true;
        ctx.active = false;
        try { ops.exec('ROLLBACK'); } catch { /* SQLite мог откатить транзакцию сам */ }
        throw err;
      }
    }),

    /** Резервная копия согласованным снимком (простое копирование файла при WAL небезопасно). */
    backupTo: (file) => enqueue(() => {
      ops.run('VACUUM INTO ?', [file]);
    }),

    /** Дожидается очереди и закрывает файл. */
    async close() {
      if (inTx.getStore()?.active) throw new Error('db.close() внутри db.tx: очередь ждала бы сама себя');
      if (closed) return;
      closed = true;
      await tail;
      cache.clear();
      raw.close();
    },
  };
  return db;
}
