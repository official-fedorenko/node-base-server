// Core assembly: HTTP server, router, static files, errors, /health, graceful shutdown.
// Sessions, CSRF, DB, templates and the language prefix are wired in by later steps.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createRouter } from './router.js';
import { createStatic } from './static.js';
import { HttpError, sendError } from './errors.js';
import { DEFAULT_BODY_LIMIT, parseBody, readBody, parseForm } from './body.js';
import { join } from 'node:path';
import { createViews } from './views.js';
import { createFlash, collectToasts, FLASH_COOKIE } from './flash.js';
import { MODES } from './themes.js';
import { createThemes } from './themes.js';
import { loadI18n } from './i18n.js';
import { resolveRequest, localizedPath } from './lang.js';
import { buildHead, robotsTxt, collectEntries, buildSitemaps } from './seo.js';
import { createPasswordHasher } from './password.js';
import { createSessions } from './session.js';
import { checkCsrf } from './csrf.js';
import { createLoginLimiter } from './loginlimit.js';
import { clientIp, cookieIsSecure, addVary } from './request.js';
import { cookieValue, isApiPath } from './lang.js';
import { setModuleEnabled } from './modules.js';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const GRACE_MS = 10_000; // how long to wait for active requests to finish on shutdown
const HOOK_TIMEOUT_MS = 5_000; // how long to wait for a single shutdown hook
// Behind nginx/Caddy, Node keep-alive must outlive the proxy one (usually 60 s), otherwise random 502s.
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
  let homeHandler = null;
  const menuProviders = [];
  const fallbackHandlers = [];
  let active = 0; // requests currently being handled
  let idleWaiters = [];
  let closePromise = null;
  let i18n = null;
  const sitemapProviders = [];
  let sitemapCache = null; // { at, value }
  const views = createViews({ dirs: [config.dirs.views], cache: config.isProd });
  const themes = createThemes({ config, db, log });
  const flash = createFlash(config.sessionSecret || 'dev-only-session-key');
  const hasher = createPasswordHasher(passwordOptions);
  const limiter = createLoginLimiter(loginLimitOptions);
  const sessions = db ? createSessions({ db, config }) : null;

  const app = {
    config,
    log,
    router,
    events,
    db, // { sqlite, pg? } or undefined in tests without a DB
    modules: { loaded: [], skipped: [], manifests: new Map() }, // filled by loadModules
    readBody,
    parseBody,
    get shuttingDown() { return shuttingDown; },
    setUserLoader(fn) { userLoader = fn; },
    get userLoader() { return userLoader; },
    onShutdown(fn) { shutdownHooks.push(fn); },
    /** Takes over the home page: fn(req, res) returns true if it sent the response, otherwise the stock home page is shown. */
    setHomeHandler(fn) { if (typeof fn !== 'function') throw new TypeError('setHomeHandler: a function is required'); homeHandler = fn; },
    /**
     * Pages without a route: fn(req, res) is asked for GET and HEAD requests that matched no route and no static file
     * (only for prefixed paths, or for all paths when there is one language). Returns true if it sent the response.
     * Used by the pages module: a top-level /:slug route would also swallow files of public/ and unprefixed paths.
     */
    addFallbackHandler(fn) { if (typeof fn !== 'function') throw new TypeError('addFallbackHandler: a function is required'); fallbackHandlers.push(fn); },
    /** Paths of all registered routes (the pages module refuses slugs that would shadow them). */
    routePaths: () => router.routes().map((r) => r.path),
    /**
     * Site menu: fn(req) returns an array (or a promise of one) of { title, url }. app.render passes the merged list to
     * the templates of the site area as `menu` ({ title, url, current }): at most 12 items, title plain text up to 60
     * characters, url a relative path or an http(s) address. A failing provider is logged and skipped.
     */
    addMenuProvider(fn) { if (typeof fn !== 'function') throw new TypeError('addMenuProvider: a function is required'); menuProviders.push(fn); },
    /** Extra links of the admin menu, added by modules: items { href: '/admin/x', key: 'dictionary.key' }. */
    adminLinks: [],
    addSitemapProvider(fn) { if (typeof fn !== 'function') throw new TypeError('addSitemapProvider: a function is required'); sitemapProviders.push(fn); },
    t: (lang, key, params) => (i18n ? i18n.t(lang, key, params) : String(key)),
    hashPassword: (p) => hasher.hash(p),
    verifyPassword: (p, hash) => hasher.verify(p, hash),
    needsRehash: (hash) => hasher.needsRehash(hash),
    clientIp: (req) => clientIp(req, config),
    getSession: (req) => (sessions ? sessions.getSession(req) : Promise.resolve(null)),
    createSession: (req, res, userId) => sessions.createSession(req, res, userId),
    destroySession: (req, res) => sessions.destroySession(req, res),
    destroyUserSessions: (userId, exceptReq) => sessions.destroyUserSessions(userId, exceptReq),
    listUserSessions: (userId, req) => sessions.listUserSessions(userId, req),
  };

  /**
   * Current request user (via the auth loader) or null. The result is cached on req.
   * No session, no loader, user not found or blocked: null.
   */
  app.themes = themes;
  const rescanThemes = themes.rescan;
  themes.rescan = () => { rescanThemes(); views.clear(); }; // a theme changed on disk: drop cached templates too

  app.getUser = (req) => {
    if (req._user !== undefined) return Promise.resolve(req._user);
    return (async () => {
      // null is cached too: render, guards and the handler all ask, and a guest must not cost queries each time.
      const resolve = async () => {
        if (!userLoader) return null;
        const session = await app.getSession(req);
        if (!session) return null;
        const user = await userLoader(session.userId);
        return !user || user.blocked ? null : user;
      };
      const user = await resolve();
      if (req._user === undefined) req._user = user; // a login or logout during the lookup has already set it
      return req._user;
    })();
  };

  /** Enables or disables a module (takes effect after restart); throws an Error with a clear message. */
  app.setModuleEnabled = (name, enabled) => setModuleEnabled(db.sqlite, app.modules.manifests, name, enabled);

  /** Writes to the action log. userId: who acted; req supplies the client address. A write failure is only logged. */
  app.audit = async ({ userId = null, action, target = null, details = null, req = null }) => {
    try {
      await db.sqlite.run('INSERT INTO audit_log (at, user_id, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?)',
        [Date.now(), userId, String(action), target == null ? null : String(target), details == null ? null : JSON.stringify(details), req ? clientIp(req, config) : null]);
    } catch (err) {
      log.error('Failed to write the action log', err);
    }
  };

  /** Loads core and loaded-module dictionaries and adds module views folders. Called after loadModules. */
  app.initI18n = async () => {
    const modules = app.modules.loaded.map((name) => ({ name, dir: join(config.dirs.modules, name) }));
    views.dirs.push(...modules.map((m) => join(m.dir, 'views')));
    i18n = await loadI18n({ langs: config.langs, defaultLang: config.defaultLang, dir: config.dirs.i18n, modules, log, packsDir: config.dirs.langs });
  };

  /**
   * Sends an HTML page: template view with context data (title and description go into {{head}}).
   * lang, siteUrl and langs (for the switcher: code, url, current) are added to the context.
   */
  const MENU_MAX = 12;
  const menuUrlOk = (u) => {
    if (typeof u !== 'string' || u.length > 500 || /[\x00-\x20\x7f\\]/.test(u)) return false;
    if (u.startsWith('/')) return !u.startsWith('//');
    try { const p = new URL(u).protocol; return p === 'http:' || p === 'https:'; } catch { return false; }
  };
  async function collectMenu(req, path) {
    const out = [];
    for (const fn of menuProviders) {
      try {
        const items = await fn(req);
        for (const it of Array.isArray(items) ? items : []) {
          if (out.length >= MENU_MAX) break;
          const title = typeof it?.title === 'string' ? it.title.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : '';
          if (!title || title.length > 60 || !menuUrlOk(it.url)) continue;
          out.push({ title, url: it.url, current: it.url === path || it.url === localizedPath(config, req.lang, path) });
        }
      } catch (err) {
        log.error(`Menu provider failed: ${err?.message ?? err}`);
      }
    }
    return out;
  }

  app.render = async (req, res, view, data = {}, { status = 200 } = {}) => {
    const opts = req.route?.options ?? {};
    const localized = opts.lang !== false;
    const path = req.path ?? '/';
    const langs = (opts.langs ?? config.langs).filter((l) => config.langs.includes(l));
    const ctx = {
      ...data,
      lang: req.lang,
      siteUrl: config.siteUrl,
      siteName: config.siteName,
      viewer: await (async () => { const u = await app.getUser(req); return u ? { login: u.login, isAdmin: u.role === 'admin' } : null; })(),
      menu: (opts.area ?? 'site') === 'site' ? await collectMenu(req, path) : [],
      langs: config.multiLang && localized ? langs.map((code) => ({ code, url: localizedPath(config, code, path), current: code === req.lang })) : [],
    };
    const head = buildHead(config, { lang: req.lang, path, title: data.title, description: data.description, langs: opts.langs, localized });
    // Notifications: a one-time cookie from res.flash, data.toasts and the older data.message.
    let flashed = null;
    const sealed = cookieValue(req.headers.cookie, FLASH_COOKIE);
    if (sealed) {
      const f = flash.open(sealed);
      if (f) flashed = { type: f.type, text: app.t(req.lang, f.key, f.params) };
      res.appendHeader('Set-Cookie', `${FLASH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${cookieIsSecure(req, config) ? '; Secure' : ''}`);
    }
    ctx.toasts = collectToasts({ flashed, data });
    ctx.message = '';
    const theme = await themes.pick(opts.area ?? 'site');
    // Colour mode: the visitor's cookie, only for a theme that offers both modes (see theme.json "modes").
    const switchable = (theme?.modes.length ?? 0) === MODES.length;
    const wanted = cookieValue(req.headers.cookie, 'mode');
    ctx.mode = switchable && MODES.includes(wanted) ? wanted : 'auto';
    ctx.hasModes = switchable;
    ctx.modes = switchable ? [...MODES, 'auto'].map((value) => ({ value, label: app.t(req.lang, `site.mode.${value}`), current: value === ctx.mode })) : [];
    ctx.modeNext = ((req.url ?? '/').split('?')[0]) || '/';
    // A page carrying the viewer's login and buttons must never be served from a shared cache to someone else.
    if (switchable || ctx.viewer) addVary(res, 'Cookie');
    if (ctx.viewer && !res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', 'private');
    const links = theme ? theme.styles[opts.area ?? 'site'].map((f) => `<link rel="stylesheet" href="/themes/${theme.name}/${f}">`).join('\n') : '';
    const html = await views.render(view, ctx, { t: (key, params) => app.t(req.lang, key, params), head: links ? `${head}\n${links}` : head }, themes.viewDirs(theme));
    const body = Buffer.from(html, 'utf8');
    // The language of unprefixed pages comes from a cookie: caches must know this.
    if (!localized) addVary(res, 'Cookie');
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Content-Language': req.lang });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  async function sitemaps() {
    // Parallel requests share one recomputation; the result lives for SITEMAP_TTL_MS.
    if (sitemapCache && Date.now() - sitemapCache.at < SITEMAP_TTL_MS) return sitemapCache.promise;
    const promise = collectEntries(config, router.routes(), sitemapProviders, log).then((entries) => buildSitemaps(config, entries));
    sitemapCache = { at: Date.now(), promise };
    promise.catch(() => { if (sitemapCache?.promise === promise) sitemapCache = null; });
    return promise;
  }

  /** robots.txt, sitemap.xml and sitemap-N.xml: service paths without a language prefix. Returns true if a response was sent. */
  async function serveService(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    let type;
    let body;
    if (pathname === '/robots.txt') { type = 'text/plain; charset=utf-8'; body = robotsTxt(config); } else if (pathname === '/sitemap.xml' || SITEMAP_FILE_RE.test(pathname)) {
      const { files, index } = await sitemaps();
      const n = pathname === '/sitemap.xml' ? 0 : Number(SITEMAP_FILE_RE.exec(pathname)[1]);
      body = n === 0 ? (index ?? files[0]) : (index ? files[n - 1] : undefined);
      if (body === undefined) return false; // no such file: 404
      type = 'application/xml; charset=utf-8';
    } else return false;
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=300' });
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }


  // --- response helpers -----------------------------------------------------------------------
  function extend(res) {
    res.json = (data, status = 200) => {
      const body = JSON.stringify(data);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Robots-Tag': 'noindex', // JSON responses are not indexed
        'Cache-Control': 'no-store',
      });
      res.end(body);
    };
    res.redirect = (location, status = 302) => {
      res.writeHead(status, { Location: location, 'Content-Length': 0 });
      res.end();
    };
  }

  // --- /health route ------------------------------------------------------------------------
  router.get('/health', (req, res) => {
    res.json({ status: shuttingDown ? 'shutting_down' : 'ok', uptime: Math.round(process.uptime()) }, shuttingDown ? 503 : 200);
  }, { lang: false });

  // --- stock home page (replace it in a project) ----------------------------------------------
  router.get('/', async (req, res) => {
    if (homeHandler && await homeHandler(req, res)) return;
    await app.render(req, res, 'home', { title: app.t(req.lang, 'home.title') });
  }, { public: true });

  // The colour mode switcher: a POST (it sets a cookie) from any page; goes back to the page it came from.
  const safePath = (p) => p.startsWith('/') && !p.startsWith('//') && p.length <= 500 && !/[\u0000-\u001f\u007f\\]/.test(p);
  router.post('/mode', (req, res) => {
    const mode = req.body?.mode;
    if (mode === 'auto' || MODES.includes(mode)) {
      res.appendHeader('Set-Cookie', `mode=${mode}; Path=/; Max-Age=31536000; SameSite=Lax${cookieIsSecure(req, config) ? '; Secure' : ''}`);
    }
    const next = String(req.body?.next ?? '');
    return res.redirect(safePath(next) ? next : '/', 303);
  }, { lang: false });

  // --- request handling ----------------------------------------------------------------------
  async function handle(req, res) {
    const started = process.hrtime.bigint();
    const raw = req.url ?? '';
    let pathname = '[bad url]'; // do not log the raw URL: its query may contain a token
    active++;
    res.on('close', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      // close always fires; writableFinished tells a normal response from a client abort.
      const status = res.writableFinished ? res.statusCode : 'aborted';
      log[pathname === '/health' ? 'debug' : 'info'](`${req.method} ${pathname} ${status} ${ms.toFixed(1)}ms`);
      if (--active === 0) { const w = idleWaiters; idleWaiters = []; w.forEach((fn) => fn()); }
    });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    // A baseline that cannot break inline scripts or styles of themes and modules: no plugins, no <base> or
    // form hijacking, framing only by ourselves. A stricter script policy is for the project to add.
    res.setHeader('Content-Security-Policy', "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
    if (shuttingDown) res.setHeader('Connection', 'close'); // so a keep-alive connection does not outlive shutdown
    extend(res);
    // res.flash(type, key, params): a notification that survives the redirect that follows (see core/flash.js).
    res.flash = (type, key, params) => {
      res.appendHeader('Set-Cookie', `${FLASH_COOKIE}=${flash.seal({ type, key, params })}; Path=/; Max-Age=60; HttpOnly; SameSite=Lax${cookieIsSecure(req, config) ? '; Secure' : ''}`);
    };

    try {
      if (raw === '*' && req.method === 'OPTIONS') { res.writeHead(204, { Allow: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' }); res.end(); return; }
      if (!raw.startsWith('/')) throw new HttpError(400);
      const q = raw.indexOf('?');
      pathname = q < 0 ? raw : raw.slice(0, q);
      req.query = parseForm(q < 0 ? '' : raw.slice(q + 1));

      if (await serveService(req, res, pathname)) return;
      // Language prefix: from here we work with the path without it (req.path); pathname stays for the log.
      const r = resolveRequest({ method: req.method, pathname, search: q < 0 ? '' : raw.slice(q), config, router, cookie: req.headers.cookie });
      if (r.type === 'redirect') { res.redirect(r.location, r.status); return; }
      if (r.type === 'notfound') throw new HttpError(404);
      req.lang = r.lang;
      req.path = r.path;
      req.prefixed = r.prefixed === true;
      // Language switcher: an opened prefixed page remembers the language for unprefixed pages (login, admin).
      const m = router.match(req.method, req.path);
      if (m.badRequest) throw new HttpError(400);

      if (!m.found) {
        // Static files only for GET and HEAD; nonexistent and 405 are told apart by the routes of the path.
        // A top-level /:slug route would also intercept static files: we do not do that.
        // Static files only without a language prefix: otherwise a file would get duplicate addresses.
        if (!req.prefixed && (await themes.serveAsset(req, res, req.path) || await serveStatic(req, res, req.path))) return;
        if ((req.method === 'GET' || req.method === 'HEAD') && !m.allow.length && (req.prefixed || !config.multiLang)) {
          for (const fn of fallbackHandlers) if (await fn(req, res)) return;
        }
        if (req.method === 'OPTIONS' && m.allow.length) {
          res.writeHead(204, { Allow: [...m.allow, 'OPTIONS'].join(', ') }); res.end(); return;
        }
        if (m.allow.length) throw new HttpError(405, undefined, { headers: { Allow: m.allow.join(', ') } });
        throw new HttpError(404);
      }

      const { route, params } = m;
      const o = route.options;
      req.params = params;
      // Language switcher: a found prefixed page remembers the language for unprefixed pages (login, admin).
      if (req.prefixed && req.method === 'GET' && cookieValue(req.headers.cookie, 'lang') !== r.lang) {
        res.appendHeader('Set-Cookie', `lang=${r.lang}; Path=/; Max-Age=31536000; SameSite=Lax${cookieIsSecure(req, config) ? '; Secure' : ''}`);
      }
      req.route = route;
      if (o.noindex) res.setHeader('X-Robots-Tag', 'noindex');
      if (o.private) { res.setHeader('Cache-Control', 'no-store'); addVary(res, 'Cookie'); } // private pages do not stay in caches or in "back"

      // Order: CSRF, login limit (address), login and roles, and only then reading the body.
      if (BODY_METHODS.has(req.method)) {
        const csrf = checkCsrf(req, config);
        if (!csrf.ok) { log.warn(`CSRF: ${req.method} ${pathname} rejected (${csrf.reason})`); throw new HttpError(403, 'Forbidden', { code: 'csrf' }); }
      }
      let guard = null;
      if (o.loginLimit) {
        guard = limiter.begin(app.clientIp(req));
        req.loginSucceeded = () => guard.succeed(); // the login handler calls this after checking the password; without the call the attempt stays a failure
      }
      if (o.private || o.roles) {
        const user = await app.getUser(req);
        if (!user) {
          // The redirect to /login exists only if the core knows a user loader (the auth module).
          if (userLoader && req.method === 'GET' && !isApiPath(pathname)) { res.redirect(`/login?next=${encodeURIComponent(raw)}`, 302); return; }
          throw new HttpError(401);
        }
        if (o.roles && !o.roles.includes(user.role)) throw new HttpError(403);
        req.user = user;
      }

      req.bodyLimit = o.bodyLimit ?? DEFAULT_BODY_LIMIT;
      if (BODY_METHODS.has(req.method)) {
        const type = bodyType(req);
        // We parse JSON and forms ourselves; other types (multipart) are read by the handler via app.readBody(req, req.bodyLimit).
        if (type === 'application/json' || type === 'application/x-www-form-urlencoded' || type === '') {
          req.body = await parseBody(req, req.bodyLimit);
        }
      }
      if (guard) await guard.login(req.body?.[typeof o.loginLimit === 'string' ? o.loginLimit : 'login']);
      await route.handler(req, res);
    } catch (err) {
      if (!(err instanceof HttpError) || err.status >= 500) log.error(`${req.method} ${pathname}: ${err?.message ?? err}`, err);
      if (res.writableEnded) return; // the response is already sent, it must not be cut off with destroy
      sendError(req, res, err, { pathname });
    }
  }

  // --- server ---------------------------------------------------------------------------------
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => { // the error handling itself failed: do not leave the request hanging
      log.error('Request handler failure', err);
      res.destroy();
    });
  });
  // We do not override clientError: the built-in handler replies 400, 408 or 431 itself and closes the socket.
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
   * Graceful shutdown. Order matters:
   * 1) stop accepting connections, 2) wait for active requests (no longer than grace),
   * 3) shutdown hooks in reverse order (the ws module closes its post-upgrade sockets here,
   *    which the http server does not count as connections), 4) close remaining connections,
   * 5) close databases and logs. A repeated call returns the same promise.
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
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('shutdown hook timeout')), HOOK_TIMEOUT_MS); }),
        ]);
      } catch (err) {
        log.error('Error in shutdown hook', err);
      } finally {
        clearTimeout(timer);
      }
    }
    server.closeIdleConnections();
    server.closeAllConnections();
    await serverClosed;
    await db?.close(); // after the hooks: they may still use the database
    await log.close();
  })();

  return app;
}
