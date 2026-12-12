// SQLite adapter (built-in node:sqlite) with an asynchronous interface.
// There is one connection, so ALL operations go through a single queue: while a transaction runs,
// queries outside it wait. Inside db.tx do not call db.* or wait on third-party operations (network, disk).
//
// node:sqlite quirks to keep in mind:
// - the driver is synchronous: busy_timeout blocks the whole event loop while waiting (up to busyTimeout ms);
// - result rows come without a prototype (no Object.prototype methods);
// - an INTEGER above 2^53 cannot be read (ERR_OUT_OF_RANGE): safe for ids and counters;
// - run().lastId is meaningful only after INSERT (after UPDATE and DELETE it holds the previous insert's value).
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';

const STATEMENT_CACHE_MAX = 200;
const inTx = new AsyncLocalStorage();

// Allowed parameters: null, number, bigint, string, Buffer/Uint8Array; boolean becomes 1 and 0.
// undefined, Date and objects are rejected: otherwise they would silently become NULL (data loss).
const toParams = (params) => {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw new TypeError('Query parameters must be an array');
  return params.map((p, i) => {
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (p === null || ['number', 'bigint', 'string'].includes(typeof p) || p instanceof Uint8Array) return p;
    throw new TypeError(`Parameter ${i + 1}: invalid type ${p === undefined ? 'undefined' : p instanceof Date ? 'Date (pass a number or a string)' : typeof p}`);
  });
};

/**
 * openSqlite(path, { busyTimeout }) -> db
 * db: { dialect, run, get, all, exec, tx, close }
 * The SQL dialect is not rewritten: placeholders are "?".
 */
export function openSqlite(path, { busyTimeout = 5000 } = {}) {
  const raw = new DatabaseSync(path);
  // busy_timeout goes first: otherwise with a live writer (a second process) journal_mode fails at once, without waiting.
  raw.exec(`PRAGMA busy_timeout = ${Number(busyTimeout) | 0}`);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('PRAGMA synchronous = NORMAL'); // safe with WAL and noticeably faster than FULL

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

  // Synchronous operations on the connection: used by both the queue and the tx object.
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
    if (closed) return Promise.reject(new Error('Database is closed'));
    if (inTx.getStore()?.active) { // the context also lives in timers created inside tx: check the flag, not mere presence
      return Promise.reject(new Error('db.* called inside db.tx: use the tx object, otherwise the queue will hang'));
    }
    const result = tail.then(fn);
    tail = result.catch(() => {}); // one operation's error does not break the queue
    return result;
  };

  const db = {
    dialect: 'sqlite',
    run: (sql, params) => enqueue(() => ops.run(sql, params)),
    get: (sql, params) => enqueue(() => ops.get(sql, params)),
    all: (sql, params) => enqueue(() => ops.all(sql, params)),
    /** Several statements at once (migrations). */
    exec: (sql) => enqueue(() => ops.exec(sql)),

    /** Transaction: BEGIN IMMEDIATE, commit when the callback completes normally, rollback on exception. */
    tx: (fn) => enqueue(async () => {
      ops.exec('BEGIN IMMEDIATE');
      let finished = false;
      const ctx = { active: true };
      const guard = () => { if (finished) throw new Error('The tx object was used after the transaction finished'); };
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
        try { ops.exec('ROLLBACK'); } catch { /* SQLite may have rolled the transaction back itself */ }
        throw err;
      }
    }),

    /** Backup as a consistent snapshot (plain file copying is unsafe with WAL). */
    backupTo: (file) => enqueue(() => {
      ops.run('VACUUM INTO ?', [file]);
    }),

    /** Waits for the queue and closes the file. */
    async close() {
      if (inTx.getStore()?.active) throw new Error('db.close() inside db.tx: the queue would wait for itself');
      if (closed) return;
      closed = true;
      await tail;
      cache.clear();
      raw.close();
    },
  };
  return db;
}
