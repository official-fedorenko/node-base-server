// Защита от CSRF для POST, PUT, PATCH, DELETE (GET состояние не меняет).
// Порядок: Sec-Fetch-Site, затем Origin, затем Referer. Запрос без всего этого отклоняется.
import { isSecure } from './request.js';

const originOf = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
};

/** Возвращает { ok: true } или { ok: false, reason }. */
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
    return { ok: false, reason: 'нет Origin и Referer' };
  }
  if (!source) return { ok: false, reason: 'не разобран Origin или Referer' };

  if (source === originOf(config.siteUrl)) return { ok: true };
  // Локальная разработка и прокси без SITE_URL: источник должен совпасть с Host запроса (схема и порт тоже).
  // В production Host не доверяем (он приходит от клиента): там только SITE_URL, кроме localhost для проверки на месте.
  const host = req.headers.host;
  const local = host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  if (host && (!config.isProd || local) && source === `${isSecure(req, config) ? 'https' : 'http'}://${host.toLowerCase()}`) return { ok: true };
  return { ok: false, reason: 'чужой источник запроса' };
}
