// Сборка ядра: HTTP-сервер, роутер, статика, ошибки, /health, корректное завершение.
// Сессии, CSRF, БД, шаблоны и языковой префикс подключаются следующими шагами.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createRouter } from './router.js';
import { createStatic } from './static.js';
import { HttpError, sendError } from './errors.js';
import { DEFAULT_BODY_LIMIT, parseBody, readBody, parseForm } from './body.js';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const GRACE_MS = 10_000; // сколько ждём завершения активных запросов при остановке
const HOOK_TIMEOUT_MS = 5_000; // сколько ждём один хук shutdown
// За nginx/Caddy keep-alive Node должен жить дольше, чем у прокси (обычно 60 с), иначе случайные 502.
const KEEP_ALIVE_MS = 65_000;

const bodyType = (req) => String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

export function createApp({ config, log, db }) {
  const router = createRouter();
  const serveStatic = createStatic(config.dirs.public, { cache: config.isProd });
  const shutdownHooks = [];
  const events = new EventEmitter();
  let shuttingDown = false;
  let userLoader = null;
  let active = 0; // запросы, которые сейчас обрабатываются
  let idleWaiters = [];
  let closePromise = null;

  const app = {
    config,
    log,
    router,
    events,
    db, // { sqlite, pg? } или undefined в тестах без БД
    modules: { loaded: [], skipped: [], manifests: new Map() }, // заполняет loadModules
    readBody,
    parseBody,
    get shuttingDown() { return shuttingDown; },
    setUserLoader(fn) { userLoader = fn; },
    get userLoader() { return userLoader; },
    onShutdown(fn) { shutdownHooks.push(fn); },
  };

  // --- помощники ответа -----------------------------------------------------------------------
  function extend(res) {
    res.json = (data, status = 200) => {
      const body = JSON.stringify(data);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Robots-Tag': 'noindex', // ответы JSON не индексируются
        'Cache-Control': 'no-store',
      });
      res.end(body);
    };
    res.redirect = (location, status = 302) => {
      res.writeHead(status, { Location: location, 'Content-Length': 0 });
      res.end();
    };
  }

  // --- маршрут /health ------------------------------------------------------------------------
  router.get('/health', (req, res) => {
    res.json({ status: shuttingDown ? 'shutting_down' : 'ok', uptime: Math.round(process.uptime()) }, shuttingDown ? 503 : 200);
  }, { lang: false });

  // --- обработка запроса ----------------------------------------------------------------------
  async function handle(req, res) {
    const started = process.hrtime.bigint();
    const raw = req.url ?? '';
    let pathname = '[bad url]'; // сырой URL в лог не пишем: в нём может быть query с токеном
    active++;
    res.on('close', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      // close приходит всегда; writableFinished отличает нормальный ответ от обрыва клиентом.
      const status = res.writableFinished ? res.statusCode : 'aborted';
      log[pathname === '/health' ? 'debug' : 'info'](`${req.method} ${pathname} ${status} ${ms.toFixed(1)}ms`);
      if (--active === 0) { const w = idleWaiters; idleWaiters = []; w.forEach((fn) => fn()); }
    });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (shuttingDown) res.setHeader('Connection', 'close'); // чтобы keep-alive-соединение не пережило остановку
    extend(res);

    try {
      if (raw === '*' && req.method === 'OPTIONS') { res.writeHead(204, { Allow: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' }); res.end(); return; }
      if (!raw.startsWith('/')) throw new HttpError(400);
      const q = raw.indexOf('?');
      pathname = q < 0 ? raw : raw.slice(0, q);
      req.query = parseForm(q < 0 ? '' : raw.slice(q + 1));

      const m = router.match(req.method, pathname);
      if (m.badRequest) throw new HttpError(400);

      if (!m.found) {
        // Статика только для GET и HEAD; несуществующее и 405 различаем по маршрутам пути.
        // Маршрут вида /:slug на верхнем уровне перехватил бы и статические файлы: так не делаем.
        if (await serveStatic(req, res, pathname)) return;
        if (req.method === 'OPTIONS' && m.allow.length) {
          res.writeHead(204, { Allow: [...m.allow, 'OPTIONS'].join(', ') }); res.end(); return;
        }
        if (m.allow.length) throw new HttpError(405, undefined, { headers: { Allow: m.allow.join(', ') } });
        throw new HttpError(404);
      }

      const { route, params } = m;
      const o = route.options;
      req.params = params;
      req.route = route;
      if (o.noindex) res.setHeader('X-Robots-Tag', 'noindex');

      // Проверка входа пока заглушка: загрузчика пользователей нет, значит все закрытые маршруты отвечают 401.
      // Настоящая проверка (сессия, роли, редирект на /login) подключается вместе с модулем auth.
      // Порядок на будущее: вход, CSRF и loginLimit идут ДО чтения тела.
      if (o.private) throw new HttpError(401);

      req.bodyLimit = o.bodyLimit ?? DEFAULT_BODY_LIMIT;
      if (BODY_METHODS.has(req.method)) {
        const type = bodyType(req);
        // JSON и формы разбираем сами; прочие типы (multipart) читает обработчик через app.readBody(req, req.bodyLimit).
        if (type === 'application/json' || type === 'application/x-www-form-urlencoded' || type === '') {
          req.body = await parseBody(req, req.bodyLimit);
        }
      }
      await route.handler(req, res);
    } catch (err) {
      if (!(err instanceof HttpError) || err.status >= 500) log.error(`${req.method} ${pathname}: ${err?.message ?? err}`, err);
      if (res.writableEnded) return; // ответ уже отправлен, обрезать его destroy-ем нельзя
      sendError(req, res, err, { pathname });
    }
  }

  // --- сервер ---------------------------------------------------------------------------------
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => { // сбой самой обработки ошибки: не оставляем запрос висеть
      log.error('Сбой обработчика запроса', err);
      res.destroy();
    });
  });
  // clientError не переопределяем: встроенный обработчик сам отвечает 400, 408 или 431 и закрывает сокет.
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  app.server = server;

  app.listen = (port = config.port, host = config.host || undefined) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(server.address()); });
  });

  const waitIdle = (ms) => new Promise((resolve) => {
    if (active === 0) return resolve();
    const timer = setTimeout(resolve, ms);
    idleWaiters.push(() => { clearTimeout(timer); resolve(); });
  });

  /**
   * Корректное завершение. Порядок важен:
   * 1) перестаём принимать соединения, 2) ждём активные запросы (не дольше grace),
   * 3) хуки shutdown в обратном порядке (модуль ws закрывает здесь свои сокеты после upgrade,
   *    которые http-сервер не считает за соединения), 4) закрываем оставшиеся соединения,
   * 5) закрываем базы и логи. Повторный вызов возвращает тот же промис.
   */
  app.close = ({ grace = GRACE_MS } = {}) => closePromise ??= (async () => {
    shuttingDown = true;
    const serverClosed = new Promise((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    await waitIdle(grace);
    for (const hook of [...shutdownHooks].reverse()) {
      let timer;
      try {
        await Promise.race([
          hook(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('таймаут хука shutdown')), HOOK_TIMEOUT_MS); }),
        ]);
      } catch (err) {
        log.error('Ошибка в хуке shutdown', err);
      } finally {
        clearTimeout(timer);
      }
    }
    server.closeIdleConnections();
    server.closeAllConnections();
    await serverClosed;
    await db?.close(); // после хуков: они могут ещё пользоваться базой
    await log.close();
  })();

  return app;
}
