// Router: registering routes with options and lookup by method and path.
// Knows nothing about HTTP objects or the language prefix: server.js and i18n handle those.

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const OPTION_KEYS = new Set(['private', 'roles', 'noindex', 'public', 'bodyLimit', 'lang', 'langs', 'loginLimit', 'area']);
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function fail(method, path, msg) {
  throw new Error(`Route ${method.toUpperCase()} ${path}: ${msg}`);
}

/** Validates and normalizes route options, computes the implied flags. */
export function normalizeOptions(method, path, options = {}) {
  if (options === null || typeof options !== 'object') fail(method, path, 'options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.has(key)) fail(method, path, `unknown option "${key}"`);
  }
  const o = { ...options };
  o.lang ??= true;
  o.loginLimit ??= false;
  if (o.area !== undefined && o.area !== 'site' && o.area !== 'admin') fail(method, path, 'area: "site" or "admin"');
  o.public ??= false;
  if (typeof o.loginLimit === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(o.loginLimit)) { /* name of the body field with the login */ } else if (o.loginLimit !== undefined && typeof o.loginLimit !== 'boolean') fail(method, path, 'loginLimit: true, false or the name of the body field with the login');
  for (const flag of ['private', 'noindex', 'public', 'lang']) {
    if (o[flag] !== undefined && typeof o[flag] !== 'boolean') fail(method, path, `${flag} must be true or false`);
  }
  if (o.roles !== undefined) {
    if (!Array.isArray(o.roles) || !o.roles.length || o.roles.some((r) => typeof r !== 'string' || !r)) {
      fail(method, path, 'roles: a non-empty array of strings');
    }
    o.roles = Object.freeze([...o.roles]);
  }
  if (o.bodyLimit !== undefined && !(Number.isInteger(o.bodyLimit) && o.bodyLimit > 0)) {
    fail(method, path, 'bodyLimit: a positive integer number of bytes');
  }
  if (o.langs !== undefined) {
    if (!Array.isArray(o.langs) || !o.langs.length || o.langs.some((l) => typeof l !== 'string')) {
      fail(method, path, 'langs: a non-empty array of language codes');
    }
    o.langs = Object.freeze([...o.langs]);
  }
  if (o.roles) o.private = true; // roles implies private
  if (o.private) o.noindex = true; // private implies noindex
  if (o.public && (o.private || o.noindex || o.lang === false)) {
    fail(method, path, 'public is incompatible with private, roles, noindex and lang: false');
  }
  if (o.public && (method !== 'get' || path.includes('/:'))) {
    fail(method, path, 'public only for GET and without path parameters (otherwise the route will not get into the sitemap)');
  }
  if (o.langs && o.lang === false) fail(method, path, 'langs makes no sense with lang: false');
  if (o.loginLimit && method !== 'post') fail(method, path, 'loginLimit only for POST');
  o.private = !!o.private;
  o.noindex = !!o.noindex;
  return Object.freeze(o);
}

function compile(method, path) {
  if (typeof path !== 'string' || !path.startsWith('/') || /[?#\s]/.test(path)) {
    fail(method, String(path), 'the path must start with "/" and must not contain "?", "#" or spaces');
  }
  const names = new Set();
  const segments = path === '/' ? [] : path.slice(1).split('/').map((seg) => {
    if (seg === '') fail(method, path, 'empty segment (double or trailing "/")');
    if (!seg.startsWith(':')) return { literal: seg };
    const name = seg.slice(1);
    if (!PARAM_NAME.test(name)) fail(method, path, `bad parameter name "${seg}"`);
    if (names.has(name)) fail(method, path, `parameter "${name}" is repeated`);
    names.add(name);
    return { param: name };
  });
  return segments;
}

// Pattern key for finding duplicates: parameter names do not matter (/a/:x and /a/:y are the same route).
const shapeKey = (segments) => segments.map((s) => (s.literal ?? ':')).join('/');

// Static segments take priority over parameters: compared left to right.
function bySpecificity(a, b) {
  if (a.segments.length !== b.segments.length) return a.segments.length - b.segments.length;
  for (let i = 0; i < a.segments.length; i++) {
    const x = a.segments[i].literal === undefined ? 1 : 0;
    const y = b.segments[i].literal === undefined ? 1 : 0;
    if (x !== y) return x - y;
  }
  return a.order - b.order;
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return null; }
}

export function createRouter() {
  const routes = []; // { method, path, segments, handler, options, order }
  let order = 0;

  function add(entry) {
    const key = entry.method + ' ' + shapeKey(entry.segments);
    if (routes.some((r) => r.method + ' ' + shapeKey(r.segments) === key)) {
      fail(entry.method, entry.path, 'such a route is already registered');
    }
    routes.push({ ...entry, order: order++ });
    routes.sort(bySpecificity);
  }

  function build(method, path, handler, options) {
    if (typeof handler !== 'function') fail(method, String(path), 'the handler must be a function');
    return { method, path, segments: compile(method, path), handler, options: normalizeOptions(method, path, options) };
  }

  const router = {
    /**
     * Finds a route. Result:
     *  { found: true, route, params }       route found (HEAD is looked up as GET)
     *  { found: false, allow: [...], routes }  the path exists, the method does not (405); routes: the routes of this path
     *  { found: false, allow: [], routes: [] } no such path (404)
     * Literals are compared with the raw segment without decoding (/%61bout does not equal /about): this is intentional.
     * pathname must be a path without a query and start with "/"; OPTIONS * is handled by the server.
     *  { found: false, badRequest: true }   the path has a broken %-sequence (400)
     */
    match(method, pathname) {
      const wanted = method.toLowerCase();
      const parts = pathname === '/' ? [] : pathname.slice(1).split('/');
      const allow = new Set();
      const pathRoutes = []; // all routes with a matching path (the server needs them for lang:false even on 405)
      for (const r of routes) {
        if (r.segments.length !== parts.length) continue;
        const params = Object.create(null);
        let ok = true;
        for (let i = 0; i < parts.length && ok; i++) {
          const seg = r.segments[i];
          if (seg.literal !== undefined) {
            ok = seg.literal === parts[i];
          } else {
            const v = safeDecode(parts[i]);
            if (v === null) return { found: false, badRequest: true };
            if (v === '') ok = false;
            else params[seg.param] = v;
          }
        }
        if (!ok) continue;
        if (r.method === wanted || (wanted === 'head' && r.method === 'get')) {
          return { found: true, route: r, params };
        }
        pathRoutes.push(r);
        allow.add(r.method.toUpperCase());
        if (r.method === 'get') allow.add('HEAD');
      }
      return { found: false, allow: [...allow], routes: pathRoutes };
    },

    /** A copy of the route list (for the sitemap, the language prefix, etc.). */
    routes: () => routes.slice(),

    /**
     * A temporary list for a module: routes get into the router only after commit().
     * Returns { router, commit, abandon }: the module gets only the router (without commit),
     * commit and abandon are held by the loader. If commit() throws (path conflict), nothing from this list
     * remains in the router. After commit or abandon the router throws an error:
     * routes are registered only inside register(), otherwise they would be silently lost.
     */
    scoped() {
      const pending = [];
      let sealed = false;
      const facade = {};
      for (const m of METHODS) {
        facade[m] = (path, handler, options) => {
          if (sealed) throw new Error('Routes are registered only inside the module register()');
          pending.push(build(m, path, handler, options));
          return facade;
        };
      }
      return {
        router: Object.freeze(facade),
        commit() {
          sealed = true;
          const snapshot = routes.slice();
          const savedOrder = order;
          try {
            for (const entry of pending) add(entry);
          } catch (err) {
            routes.length = 0;
            routes.push(...snapshot);
            order = savedOrder;
            throw err;
          }
          pending.length = 0;
        },
        /** The module failed to load: the list is discarded, late calls throw an error. */
        abandon() {
          sealed = true;
          pending.length = 0;
        },
      };
    },
  };

  for (const m of METHODS) {
    router[m] = (path, handler, options) => { add(build(m, path, handler, options)); return router; };
  }
  return router;
}
