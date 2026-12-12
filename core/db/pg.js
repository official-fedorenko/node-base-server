// Postgres adapter (the pg package is installed only if Postgres is chosen). Same interface as SQLite:
// run, get, all, exec, tx, close. SQL is dialect-specific: placeholders $1, $2 (the adapter rewrites nothing).
//
// Notes:
// - BIGINT and NUMERIC arrive as strings (that is how pg returns them): convert to Number where it is safe;
// - run().lastId is taken from RETURNING id if the query has it, otherwise null;
// - a dropped idle connection must not crash the process: the pool error is logged;
// - inside db.tx use only the tx object: calling db.run/get/all inside tx takes another connection
//   from the pool and runs outside the transaction (in SQLite that is an error). With 10 or more concurrent
//   tx that wait on db.* inside, the pool will deadlock.

const MAX_POOL = 10;

/** Connection string without the password (for messages and logs). */
export function redactUrl(url) {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    if (u.username) u.username = u.username.slice(0, 1) + '***';
    return u.toString();
  } catch { return '[postgres url]'; }
}

const toParams = (params) => {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw new TypeError('Query parameters must be an array');
  params.forEach((p, i) => {
    const ok = p === null || ['number', 'bigint', 'string', 'boolean'].includes(typeof p) || p instanceof Uint8Array || p instanceof Date;
    if (!ok) throw new TypeError(`Parameter ${i + 1}: invalid type ${p === undefined ? 'undefined' : typeof p} (pass objects as a JSON string)`);
  });
  return params;
};

const RETURNING_ID = /\breturning\b[^;]*\bid\b/i;

async function loadPg(pgModule) {
  if (pgModule) return pgModule;
  try {
    const mod = await import('pg');
    return mod.default ?? mod;
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND' || err.code === 'MODULE_NOT_FOUND') {
      throw new Error('The pg package is not installed: run node setup.js install (or npm install pg) if Postgres is chosen');
    }
    throw err;
  }
}

/** openPg(url, { log, pgModule, max }) -> db. pgModule is for tests (replaces the pg package). */
export async function openPg(url, { log, pgModule, max = MAX_POOL } = {}) {
  const pg = await loadPg(pgModule);
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, statement_timeout: 60_000 });
  pool.on('error', (err) => log?.error(`Postgres: connection error in the pool: ${err.message}`));
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    await pool.end().catch(() => {});
    throw new Error(`Could not connect to Postgres (${redactUrl(url)}): ${err.message}`);
  }

  let closed = false;
  const live = () => { if (closed) throw new Error('Database is closed'); };

  const ops = (q) => ({
    async run(sql, params) {
      const r = await q.query(sql, toParams(params));
      const id = RETURNING_ID.test(sql) ? r.rows?.[0]?.id : undefined;
      return { changes: r.rowCount ?? 0, lastId: id === undefined ? null : Number(id) };
    },
    async get(sql, params) { return (await q.query(sql, toParams(params))).rows[0]; },
    async all(sql, params) { return (await q.query(sql, toParams(params))).rows; },
    /** Several statements at once (migrations): without parameters pg uses the simple protocol. */
    async exec(sql) { await q.query(sql); },
  });

  const base = ops(pool);
  return {
    dialect: 'pg',
    run: async (s, p) => { live(); return base.run(s, p); },
    get: async (s, p) => { live(); return base.get(s, p); },
    all: async (s, p) => { live(); return base.all(s, p); },
    exec: async (s) => { live(); return base.exec(s); },

    /** Transaction on a dedicated pool connection: commit on normal completion, rollback on exception. */
    async tx(fn) {
      live();
      const client = await pool.connect();
      let finished = false;
      let broken = false;
      const guard = () => { if (finished) throw new Error('The tx object was used after the transaction finished'); };
      // While the client is busy with a transaction the pool does not catch its errors: without a listener a dropped connection would crash the process.
      const onError = (err) => { broken = true; log?.error(`Postgres: connection error in a transaction: ${err.message}`); };
      client.on('error', onError);
      const inner = ops(client);
      const tx = {
        dialect: 'pg',
        run: (s, p) => { guard(); return inner.run(s, p); },
        get: (s, p) => { guard(); return inner.get(s, p); },
        all: (s, p) => { guard(); return inner.all(s, p); },
        exec: (s) => { guard(); return inner.exec(s); },
      };
      try {
        await client.query('BEGIN');
        const result = await fn(tx);
        finished = true;
        await client.query('COMMIT');
        return result;
      } catch (err) {
        finished = true;
        try { await client.query('ROLLBACK'); } catch { broken = true; } // connection in an unknown state: do not return it to the pool
        throw err;
      } finally {
        client.off?.('error', onError);
        client.release(broken ? true : undefined);
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}
