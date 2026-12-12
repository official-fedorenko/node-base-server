// Сборка ядра: HTTP-сервер, роутер, статика, ошибки, /health, корректное завершение.
// Сессии, CSRF, БД, шаблоны и языковой префикс подключаются следующими шагами.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createRouter } from './router.js';
import { createStatic } from './static.js';
import { HttpError, sendError } from './errors.js';
import { DEFAULT_BODY_LIMIT, parseBody, readBody, parseForm } from './body.js';
import { join } from 'node:path';
import { createViews } from './views.js';
import { loadI18n } from './i18n.js';
import { resolveRequest, localizedPath } from './lang.js';
import { buildHead, robotsTxt, collectEntries, buildSitemaps } from './seo.js';
import { createPasswordHasher } from './password.js';
import { createSessions } from './session.js';
import { checkCsrf } from './csrf.js';
import { createLoginLimiter } from './loginlimit.js';
import { clientIp, isSecure } from './request.js';
import { cookieValue, isApiPath } from './lang.js';
import { setModuleEnabled } from './modules.js';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const GRACE_MS = 10_000; // сколько ждём завершения активных запросов при остановке
const HOOK_TIMEOUT_MS = 5_000; // сколько ждём один хук shutdown
// За nginx/Caddy keep-alive Node должен жить дольше, чем у прокси (обычно 60 с), иначе случайные 502.
const KEEP_ALIVE_MS = 65_000;

const SITEMAP_TTL_MS = 60_000;
const SITEMAP_FILE_RE = /^\/sitemap-([1-9]\d{0,5})\.xml$/;

const bodyType = (req) => String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

export function createApp({ config, log, db, passwordOptions, loginLimitOptions }) {
  const router = createRouter();
  const serveStatic = createStatic(config.dirs.public, { cache: config.isProd });
  const shutdownHooks = [];
  const events = new EventEmitter();
  let shuttingDown = false;
  let userLoader = null;
  let active = 0; // запросы, которые сейчас обрабатываются
  let idleWaiters = [];
  let closePromise = null;
  let i18n = null;
  const sitemapProviders = [];
  let sitemapCache = null; // { at, value }
  const views = createViews({ dirs: [config.dirs.views], cache: config.isProd });
  const hasher = createPasswordHasher(passwordOptions);
  const limiter = createLoginLimiter(loginLimitOptions);
  const sessions = db ? createSessions({ db, config }) : null;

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
    addSitemapProvider(fn) { if (typeof fn !== 'function') throw new TypeError('addSitemapProvider: нужна функция'); sitemapProviders.push(fn); },
    t: (lang, key, params) => (i18n ? i18n.t(lang, key, params) : String(key)),
    hashPassword: (p) => hasher.hash(p),
    verifyPassword: (p, hash) => hasher.verify(p, hash),
    needsRehash: (hash) => hasher.needsRehash(hash),
    clientIp: (req) => clientIp(req, config),
    getSession: (req) => (sessions ? sessions.getSession(req) : Promise.resolve(null)),
    createSession: (req, res, userId) => sessions.createSession(req, res, userId),
    destroySession: (req, res) => sessions.destroySession(req, res),
    destroyUserSessions: (userId, exceptReq) => sessions.destroyUserSessions(userId, exceptReq),
  };

  /**
   * Текущий пользователь запроса (через загрузчик auth) или null. Результат запоминается в req.
   * Нет сессии, нет загрузчика, пользователь не найден или заблокирован: null.
   */
  app.getUser = (req) => {
    if (req._user !== undefined) return Promise.resolve(req._user);
    return (async () => {
      if (!userLoader) return null;
      const session = await app.getSession(req);
      if (!session) return null;
      const user = await userLoader(session.userId);
      if (!user || user.blocked) return null;
      req._user = user;
      return user;
    })();
  };

  /** Включает или выключает модуль (применяется после перезапуска); бросает Error с понятным текстом. */
  app.setModuleEnabled = (name, enabled) => setModuleEnabled(db.sqlite, app.modules.manifests, name, enabled);

  /** Запись в журнал действий. userId: кто действовал; req даёт адрес клиента. Сбой записи только логируется. */
  app.audit = async ({ userId = null, action, target = null, details = null, req = null }) => {
    try {
      await db.sqlite.run('INSERT INTO audit_log (at, user_id, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?)',
        [Date.now(), userId, String(action), target == null ? null : String(target), details == null ? null : JSON.stringify(details), req ? clientIp(req, config) : null]);
    } catch (err) {
      log.error('Не удалось записать журнал действий', err);
    }
  };

  /** Загружает словари ядра и загруженных модулей и добавляет папки views модулей. Вызывается после loadModules. */
  app.initI18n = async () => {
    const modules = app.modules.loaded.map((name) => ({ name, dir: join(config.dirs.modules, name) }));
    views.dirs.push(...modules.map((m) => join(m.dir, 'views')));
    i18n = await loadI18n({ langs: config.langs, defaultLang: config.defaultLang, dir: config.dirs.i18n, modules, log });
  };

  /**
   * Отдаёт HTML-страницу: шаблон view с контекстом data (title и description идут в {{head}}).
   * В контекст добавляются lang, siteUrl и langs (для переключателя: code, url, current).
   */
  app.render = async (req, res, view, data = {}, { status = 200 } = {}) => {
    const opts = req.route?.options ?? {};
    const localized = opts.lang !== false;
    const path = req.path ?? '/';
    const langs = (opts.langs ?? config.langs).filter((l) => config.langs.includes(l));
    const ctx = {
      ...data,
      lang: req.lang,
      siteUrl: config.siteUrl,
      langs: config.multiLang && localized ? langs.map((code) => ({ code, url: localizedPath(config, code, path), current: code === req.lang })) : [],
    };
    const head = buildHead(config, { lang: req.lang, path, title: data.title, description: data.description, langs: opts.langs, localized });
    const html = await views.render(view, ctx, { t: (key, params) => app.t(req.lang, key, params), head });
    const body = Buffer.from(html, 'utf8');
    // Язык страниц без префикса берётся из cookie: кэши должны это знать.
    if (!localized) res.setHeader('Vary', 'Cookie');
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Content-Language': req.lang });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  async function sitemaps() {
    // Параллельные запросы делят один пересчёт; результат живёт SITEMAP_TTL_MS.
    if (sitemapCache && Date.now() - sitemapCache.at < SITEMAP_TTL_MS) return sitemapCache.promise;
    const promise = collectEntries(config, router.routes(), sitemapProviders, log).then((entries) => buildSitemaps(config, entries));
    sitemapCache = { at: Date.now(), promise };
    promise.catch(() => { if (sitemapCache?.promise === promise) sitemapCache = null; });
    return promise;
  }

  /** robots.txt, sitemap.xml и sitemap-N.xml: служебные пути без языкового префикса. Возвращает true, если ответ отправлен. */
  async function serveService(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    let type;
    let body;
    if (pathname === '/robots.txt') { type = 'text/plain; charset=utf-8'; body = robotsTxt(config); } else if (pathname === '/sitemap.xml' || SITEMAP_FILE_RE.test(pathname)) {
      const { files, index } = await sitemaps();
      const n = pathname === '/sitemap.xml' ? 0 : Number(SITEMAP_FILE_RE.exec(pathname)[1]);
      body = n === 0 ? (index ?? files[0]) : (index ? files[n - 1] : undefined);
      if (body === undefined) return false; // нет такого файла: 404
      type = 'application/xml; charset=utf-8';
    } else return false;
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=300' });
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }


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

      if (await serveService(req, res, pathname)) return;
      // Языковой префикс: дальше работаем с путём без него (req.path), pathname остаётся для лога.
      const r = resolveRequest({ method: req.method, pathname, search: q < 0 ? '' : raw.slice(q), config, router, cookie: req.headers.cookie });
      if (r.type === 'redirect') { res.redirect(r.location, r.status); return; }
      if (r.type === 'notfound') throw new HttpError(404);
      req.lang = r.lang;
      req.path = r.path;
      req.prefixed = r.prefixed === true;
      // Переключатель языка: открытая страница с префиксом запоминает язык для страниц без префикса (вход, админка).
      const m = router.match(req.method, req.path);
      if (m.badRequest) throw new HttpError(400);

      if (!m.found) {
        // Статика только для GET и HEAD; несуществующее и 405 различаем по маршрутам пути.
        // Маршрут вида /:slug на верхнем уровне перехватил бы и статические файлы: так не делаем.
        // Статика только без языкового префикса: иначе у файла появились бы дубли адресов.
        if (!req.prefixed && await serveStatic(req, res, req.path)) return;
        if (req.method === 'OPTIONS' && m.allow.length) {
          res.writeHead(204, { Allow: [...m.allow, 'OPTIONS'].join(', ') }); res.end(); return;
        }
        if (m.allow.length) throw new HttpError(405, undefined, { headers: { Allow: m.allow.join(', ') } });
        throw new HttpError(404);
      }

      const { route, params } = m;
      const o = route.options;
      req.params = params;
      // Переключатель языка: найденная страница с префиксом запоминает язык для страниц без префикса (вход, админка).
      if (req.prefixed && req.method === 'GET' && cookieValue(req.headers.cookie, 'lang') !== r.lang) {
        res.appendHeader('Set-Cookie', `lang=${r.lang}; Path=/; Max-Age=31536000; SameSite=Lax${isSecure(req, config) ? '; Secure' : ''}`);
      }
      req.route = route;
      if (o.noindex) res.setHeader('X-Robots-Tag', 'noindex');
      if (o.private) { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Vary', 'Cookie'); } // закрытое не оседает в кэшах и в «назад»

      // Порядок: CSRF, лимит входа (адрес), вход и роли, и только потом чтение тела.
      if (BODY_METHODS.has(req.method)) {
        const csrf = checkCsrf(req, config);
        if (!csrf.ok) { log.warn(`CSRF: ${req.method} ${pathname} отклонён (${csrf.reason})`); throw new HttpError(403, 'Forbidden', { code: 'csrf' }); }
      }
      let guard = null;
      if (o.loginLimit) {
        guard = limiter.begin(app.clientIp(req));
        req.loginSucceeded = () => guard.succeed(); // обработчик входа вызывает это после проверки пароля; без вызова попытка остаётся неудачей
      }
      if (o.private || o.roles) {
        const user = await app.getUser(req);
        if (!user) {
          // Редирект на /login есть только если ядру известен загрузчик пользователей (модуль auth).
          if (userLoader && req.method === 'GET' && !isApiPath(pathname)) { res.redirect(`/login?next=${encodeURIComponent(raw)}`, 302); return; }
          throw new HttpError(401);
        }
        if (o.roles && !o.roles.includes(user.role)) throw new HttpError(403);
        req.user = user;
      }

      req.bodyLimit = o.bodyLimit ?? DEFAULT_BODY_LIMIT;
      if (BODY_METHODS.has(req.method)) {
        const type = bodyType(req);
        // JSON и формы разбираем сами; прочие типы (multipart) читает обработчик через app.readBody(req, req.bodyLimit).
        if (type === 'application/json' || type === 'application/x-www-form-urlencoded' || type === '') {
          req.body = await parseBody(req, req.bodyLimit);
        }
      }
      if (guard) await guard.login(req.body?.[typeof o.loginLimit === 'string' ? o.loginLimit : 'login']);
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
