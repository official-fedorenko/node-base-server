// Роутер: регистрация маршрутов с опциями и поиск по методу и пути.
// Не знает ни про HTTP-объекты, ни про языковой префикс: это делают server.js и i18n.

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const OPTION_KEYS = new Set(['private', 'roles', 'noindex', 'public', 'bodyLimit', 'lang', 'langs', 'loginLimit']);
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function fail(method, path, msg) {
  throw new Error(`Маршрут ${method.toUpperCase()} ${path}: ${msg}`);
}

/** Проверяет и нормализует опции маршрута, вычисляет подразумеваемые флаги. */
export function normalizeOptions(method, path, options = {}) {
  if (options === null || typeof options !== 'object') fail(method, path, 'options должен быть объектом');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.has(key)) fail(method, path, `неизвестная опция «${key}»`);
  }
  const o = { ...options };
  o.lang ??= true;
  o.loginLimit ??= false;
  o.public ??= false;
  if (typeof o.loginLimit === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(o.loginLimit)) { /* имя поля тела с логином */ } else if (o.loginLimit !== undefined && typeof o.loginLimit !== 'boolean') fail(method, path, 'loginLimit: true, false или имя поля тела с логином');
  for (const flag of ['private', 'noindex', 'public', 'lang']) {
    if (o[flag] !== undefined && typeof o[flag] !== 'boolean') fail(method, path, `${flag} должен быть true или false`);
  }
  if (o.roles !== undefined) {
    if (!Array.isArray(o.roles) || !o.roles.length || o.roles.some((r) => typeof r !== 'string' || !r)) {
      fail(method, path, 'roles: непустой массив строк');
    }
    o.roles = Object.freeze([...o.roles]);
  }
  if (o.bodyLimit !== undefined && !(Number.isInteger(o.bodyLimit) && o.bodyLimit > 0)) {
    fail(method, path, 'bodyLimit: положительное целое число байт');
  }
  if (o.langs !== undefined) {
    if (!Array.isArray(o.langs) || !o.langs.length || o.langs.some((l) => typeof l !== 'string')) {
      fail(method, path, 'langs: непустой массив кодов языков');
    }
    o.langs = Object.freeze([...o.langs]);
  }
  if (o.roles) o.private = true; // roles подразумевает private
  if (o.private) o.noindex = true; // private подразумевает noindex
  if (o.public && (o.private || o.noindex || o.lang === false)) {
    fail(method, path, 'public несовместим с private, roles, noindex и lang: false');
  }
  if (o.public && (method !== 'get' || path.includes('/:'))) {
    fail(method, path, 'public только для GET и без параметров в пути (иначе маршрут не попадёт в sitemap)');
  }
  if (o.langs && o.lang === false) fail(method, path, 'langs не имеет смысла при lang: false');
  if (o.loginLimit && method !== 'post') fail(method, path, 'loginLimit только для POST');
  o.private = !!o.private;
  o.noindex = !!o.noindex;
  return Object.freeze(o);
}

function compile(method, path) {
  if (typeof path !== 'string' || !path.startsWith('/') || /[?#\s]/.test(path)) {
    fail(method, String(path), 'путь должен начинаться с «/» и не содержать «?», «#», пробелов');
  }
  const names = new Set();
  const segments = path === '/' ? [] : path.slice(1).split('/').map((seg) => {
    if (seg === '') fail(method, path, 'пустой сегмент (двойной или завершающий «/»)');
    if (!seg.startsWith(':')) return { literal: seg };
    const name = seg.slice(1);
    if (!PARAM_NAME.test(name)) fail(method, path, `плохое имя параметра «${seg}»`);
    if (names.has(name)) fail(method, path, `параметр «${name}» повторяется`);
    names.add(name);
    return { param: name };
  });
  return segments;
}

// Ключ шаблона для поиска дублей: имена параметров не важны (/a/:x и /a/:y это один маршрут).
const shapeKey = (segments) => segments.map((s) => (s.literal ?? ':')).join('/');

// Статические сегменты приоритетнее параметров: сравнение слева направо.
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
      fail(entry.method, entry.path, 'такой маршрут уже зарегистрирован');
    }
    routes.push({ ...entry, order: order++ });
    routes.sort(bySpecificity);
  }

  function build(method, path, handler, options) {
    if (typeof handler !== 'function') fail(method, String(path), 'обработчик должен быть функцией');
    return { method, path, segments: compile(method, path), handler, options: normalizeOptions(method, path, options) };
  }

  const router = {
    /**
     * Находит маршрут. Результат:
     *  { found: true, route, params }       маршрут найден (HEAD ищется как GET)
     *  { found: false, allow: [...], routes }  путь есть, метода нет (405); routes: маршруты этого пути
     *  { found: false, allow: [], routes: [] } такого пути нет (404)
     * Литералы сравниваются с сырым сегментом без декодирования (/%61bout не равен /about): это осознанно.
     * pathname должен быть путём без query и начинаться с «/»; OPTIONS * обрабатывает сервер.
     *  { found: false, badRequest: true }   в пути битая %-последовательность (400)
     */
    match(method, pathname) {
      const wanted = method.toLowerCase();
      const parts = pathname === '/' ? [] : pathname.slice(1).split('/');
      const allow = new Set();
      const pathRoutes = []; // все маршруты с подходящим путём (нужны серверу для lang:false даже при 405)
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

    /** Копия списка маршрутов (для sitemap, префикса языка и т.п.). */
    routes: () => routes.slice(),

    /**
     * Временный список для модуля: маршруты попадают в роутер только после commit().
     * Возвращает { router, commit, abandon }: модулю отдаётся только router (без commit),
     * commit и abandon держит загрузчик. Если commit() бросает (конфликт путей), в роутере
     * не остаётся ничего из этого списка. После commit или abandon router бросает ошибку:
     * маршруты регистрируются только внутри register(), иначе они молча терялись бы.
     */
    scoped() {
      const pending = [];
      let sealed = false;
      const facade = {};
      for (const m of METHODS) {
        facade[m] = (path, handler, options) => {
          if (sealed) throw new Error('Маршруты регистрируются только внутри register() модуля');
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
        /** Модуль не загрузился: список отбрасывается, поздние вызовы бросают ошибку. */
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
