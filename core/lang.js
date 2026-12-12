// Языковой префикс пути (таблица в CLAUDE.md, «Спецификации для старта»).
// resolveRequest решает по методу и пути: пропустить (с языком и путём без префикса), перенаправить или ответить 404.

const GET_LIKE = new Set(['GET', 'HEAD']);

/** Путь /api и /api/* не имеет языкового префикса. */
export const isApiPath = (p) => p === '/api' || p.startsWith('/api/');

/** Значение cookie по имени (без декодирования сложных случаев: нам нужен только код языка). */
export function cookieValue(header, name) {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Путь страницы с префиксом языка: ('ru', '/about') -> '/ru/about', ('ru', '/') -> '/ru'. */
export function localizedPath(config, lang, path) {
  if (!config.multiLang) return path;
  return path === '/' ? `/${lang}` : `/${lang}${path}`;
}

/** Путь после префикса годится для редиректа: не «//host» и без обратных слэшей (браузер считает их за «/»). */
const safeRedirectPath = (p) => !p.startsWith('//') && !p.includes('\\');

/**
 * { method, pathname, search ('' или '?a=1'), config, router, cookie } ->
 *   { type: 'pass', lang, path }                 дальше обычная обработка по path (путь без префикса)
 *   { type: 'redirect', status, location }
 *   { type: 'notfound' }
 */
export function resolveRequest({ method, pathname, search = '', config, router, cookie }) {
  const getLike = GET_LIKE.has(method);
  const { langs, defaultLang } = config;
  if (!config.multiLang) return { type: 'pass', lang: defaultLang, path: pathname };

  if (pathname === '/') return getLike ? { type: 'redirect', status: 302, location: `/${defaultLang}${search}` } : { type: 'notfound' };

  const first = pathname.split('/')[1];
  if (langs.includes(first)) {
    // Каноническая форма без завершающего слэша: /en/ -> /en, /en/about/ -> /en/about.
    if (pathname.length > 1 && pathname.endsWith('/')) {
      const target = pathname.replace(/\/+$/, '');
      if (!safeRedirectPath(target)) return { type: 'notfound' };
      return { type: 'redirect', status: getLike ? 301 : 308, location: target + search };
    }
    const rest = pathname.slice(first.length + 1) || '/';
    if (isApiPath(rest) || !safeRedirectPath(rest)) return { type: 'notfound' };
    const m = router.match(method, rest);
    if (m.badRequest) return { type: 'pass', lang: first, path: rest, prefixed: true };
    const routes = m.found ? [m.route] : m.routes;
    if (routes.some((r) => r.options.lang === false)) {
      // Маршрут без префикса (вход, админка): с префиксом его нет.
      return getLike ? { type: 'redirect', status: 301, location: rest + search } : { type: 'notfound' };
    }
    // Языки маршрута, которых нет в LANGS, игнорируются (иначе страница не существовала бы ни на одном языке).
    if (m.found && m.route.options.langs && !m.route.options.langs.includes(first) && m.route.options.langs.some((l) => langs.includes(l))) return { type: 'notfound' };
    return { type: 'pass', lang: first, path: rest, prefixed: true };
  }

  const m = router.match(method, pathname);
  const cookieLang = cookieValue(cookie, 'lang');
  const lang = langs.includes(cookieLang) ? cookieLang : defaultLang;
  if (m.badRequest || isApiPath(pathname)) return { type: 'pass', lang, path: pathname };
  const routes = m.found ? [m.route] : m.routes;
  if (!routes.length || routes.every((r) => r.options.lang === false)) return { type: 'pass', lang, path: pathname };
  if (!m.found) return { type: 'pass', lang, path: pathname }; // путь есть, метода нет: 405 даст обработчик
  if (!getLike) return { type: 'notfound' };
  const allowed = (m.route.options.langs ?? langs).filter((l) => langs.includes(l));
  if (!allowed.length) return { type: 'pass', lang, path: pathname };
  const target = allowed.includes(defaultLang) ? defaultLang : allowed[0];
  return { type: 'redirect', status: 301, location: `${localizedPath(config, target, pathname)}${search}` };
}
