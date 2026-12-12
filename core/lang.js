// Language prefix of the path (table in CLAUDE.md, "Specifications for the start").
// resolveRequest decides by method and path: pass through (with the language and the path without the prefix), redirect or answer 404.

const GET_LIKE = new Set(['GET', 'HEAD']);

/** The /api and /api/* paths have no language prefix. */
export const isApiPath = (p) => p === '/api' || p.startsWith('/api/');

/** Cookie value by name (no decoding of complex cases: we only need the language code). */
export function cookieValue(header, name) {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Page path with a language prefix: ('ru', '/about') -> '/ru/about', ('ru', '/') -> '/ru'. */
export function localizedPath(config, lang, path) {
  if (!config.multiLang) return path;
  return path === '/' ? `/${lang}` : `/${lang}${path}`;
}

/** The path after the prefix is fit for a redirect: not "//host" and with no backslashes (the browser treats them as "/"). */
const safeRedirectPath = (p) => !p.startsWith('//') && !p.includes('\\');

/**
 * { method, pathname, search ('' or '?a=1'), config, router, cookie } ->
 *   { type: 'pass', lang, path }                 normal processing by path follows (the path without the prefix)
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
    // Canonical form without a trailing slash: /en/ -> /en, /en/about/ -> /en/about.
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
      // A route without a prefix (login, admin): it does not exist with a prefix.
      return getLike ? { type: 'redirect', status: 301, location: rest + search } : { type: 'notfound' };
    }
    // Route languages that are not in LANGS are ignored (otherwise the page would exist in no language).
    if (m.found && m.route.options.langs && !m.route.options.langs.includes(first) && m.route.options.langs.some((l) => langs.includes(l))) return { type: 'notfound' };
    return { type: 'pass', lang: first, path: rest, prefixed: true };
  }

  const m = router.match(method, pathname);
  const cookieLang = cookieValue(cookie, 'lang');
  const lang = langs.includes(cookieLang) ? cookieLang : defaultLang;
  if (m.badRequest || isApiPath(pathname)) return { type: 'pass', lang, path: pathname };
  const routes = m.found ? [m.route] : m.routes;
  if (!routes.length || routes.every((r) => r.options.lang === false)) return { type: 'pass', lang, path: pathname };
  if (!m.found) return { type: 'pass', lang, path: pathname }; // the path exists but the method does not: the handler gives 405
  if (!getLike) return { type: 'notfound' };
  const allowed = (m.route.options.langs ?? langs).filter((l) => langs.includes(l));
  if (!allowed.length) return { type: 'pass', lang, path: pathname };
  const target = allowed.includes(defaultLang) ? defaultLang : allowed[0];
  return { type: 'redirect', status: 301, location: `${localizedPath(config, target, pathname)}${search}` };
}
