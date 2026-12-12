// CSRF protection for POST, PUT, PATCH, DELETE (GET does not change state).
// Order: Sec-Fetch-Site, then Origin, then Referer. A request with none of these is rejected.
import { isSecure } from './request.js';

const originOf = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
};

/** Returns { ok: true } or { ok: false, reason }. */
export function checkCsrf(req, config) {
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'same-origin') return { ok: true };
  if (site === 'cross-site') return { ok: false, reason: 'Sec-Fetch-Site: cross-site' };

  const origin = req.headers.origin;
  let source;
  if (origin !== undefined) {
    if (origin === 'null') return { ok: false, reason: 'Origin: null' };
    source = originOf(origin);
  } else if (req.headers.referer !== undefined) {
    source = originOf(req.headers.referer);
  } else {
    return { ok: false, reason: 'no Origin and Referer' };
  }
  if (!source) return { ok: false, reason: 'Origin or Referer could not be parsed' };

  if (source === originOf(config.siteUrl)) return { ok: true };
  // Local development and proxies without SITE_URL: the source must match the request Host (scheme and port too).
  // In production Host is not trusted (it comes from the client): only SITE_URL there, except localhost for on-site checks.
  const host = req.headers.host;
  const local = host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  if (host && (!config.isProd || local) && source === `${isSecure(req, config) ? 'https' : 'http'}://${host.toLowerCase()}`) return { ok: true };
  return { ok: false, reason: 'foreign request origin' };
}
