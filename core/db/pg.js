// Адаптер Postgres (пакет pg ставится только если выбран Postgres). Интерфейс тот же, что у SQLite:
// run, get, all, exec, tx, close. SQL диалектный: плейсхолдеры $1, $2 (адаптер ничего не переписывает).
//
// Особенности:
// - BIGINT и NUMERIC приходят строками (так отдаёт pg): приводите к Number там, где это безопасно;
// - run().lastId берётся из RETURNING id, если он есть в запросе, иначе null;
// - обрыв простаивающего соединения не должен ронять процесс: ошибка пула логируется;
// - внутри db.tx пользуйтесь только объектом tx: вызов db.run/get/all внутри tx берёт другое соединение
//   из пула и выполняется вне транзакции (в SQLite это ошибка). При 10 и больше одновременных tx,
//   которые внутри ждут db.*, пул встанет в взаимную блокировку.

const MAX_POOL = 10;

/** Строка подключения без пароля (для сообщений и логов). */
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
  if (!Array.isArray(params)) throw new TypeError('Параметры запроса должны быть массивом');
  params.forEach((p, i) => {
    const ok = p === null || ['number', 'bigint', 'string', 'boolean'].includes(typeof p) || p instanceof Uint8Array || p instanceof Date;
    if (!ok) throw new TypeError(`Параметр ${i + 1}: недопустимый тип ${p === undefined ? 'undefined' : typeof p} (объекты передавайте как JSON-строку)`);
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
      throw new Error('Пакет pg не установлен: выполните node setup.js install (или npm install pg), если выбран Postgres');
    }
    throw err;
  }
}

/** openPg(url, { log, pgModule, max }) -> db. pgModule нужен тестам (подмена пакета pg). */
export async function openPg(url, { log, pgModule, max = MAX_POOL } = {}) {
  const pg = await loadPg(pgModule);
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, statement_timeout: 60_000 });
  pool.on('error', (err) => log?.error(`Postgres: ошибка соединения в пуле: ${err.message}`));
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    await pool.end().catch(() => {});
    throw new Error(`Не удалось подключиться к Postgres (${redactUrl(url)}): ${err.message}`);
  }

  let closed = false;
  const live = () => { if (closed) throw new Error('База данных закрыта'); };

  const ops = (q) => ({
    async run(sql, params) {
      const r = await q.query(sql, toParams(params));
      const id = RETURNING_ID.test(sql) ? r.rows?.[0]?.id : undefined;
      return { changes: r.rowCount ?? 0, lastId: id === undefined ? null : Number(id) };
    },
    async get(sql, params) { return (await q.query(sql, toParams(params))).rows[0]; },
    async all(sql, params) { return (await q.query(sql, toParams(params))).rows; },
    /** Несколько операторов за раз (миграции): без параметров pg использует простой протокол. */
    async exec(sql) { await q.query(sql); },
  });

  const base = ops(pool);
  return {
    dialect: 'pg',
    run: async (s, p) => { live(); return base.run(s, p); },
    get: async (s, p) => { live(); return base.get(s, p); },
    all: async (s, p) => { live(); return base.all(s, p); },
    exec: async (s) => { live(); return base.exec(s); },

    /** Транзакция на отдельном соединении пула: коммит при нормальном завершении, откат при исключении. */
    async tx(fn) {
      live();
      const client = await pool.connect();
      let finished = false;
      let broken = false;
      const guard = () => { if (finished) throw new Error('Объект tx использован после завершения транзакции'); };
      // Пока клиент занят транзакцией, пул его ошибки не ловит: без слушателя обрыв связи уронил бы процесс.
      const onError = (err) => { broken = true; log?.error(`Postgres: ошибка соединения в транзакции: ${err.message}`); };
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
        try { await client.query('ROLLBACK'); } catch { broken = true; } // соединение в неизвестном состоянии: не возвращаем в пул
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
