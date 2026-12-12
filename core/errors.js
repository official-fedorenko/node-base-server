// Единый формат ошибок: исключение HttpError и отправка ответа об ошибке.

export class HttpError extends Error {
  constructor(status, message, { code, headers, cause } = {}) {
    if (!Number.isInteger(status) || status < 400 || status > 599) throw new RangeError(`HttpError: статус ${status} вне диапазона 400..599`);
    super(message ?? STATUS_TEXT[status] ?? 'Error', { cause });
    this.name = 'HttpError';
    this.status = status;
    this.code = code ?? defaultCode(status);
    this.headers = headers ?? {};
    this.expose = status < 500; // текст 5xx клиенту не показываем
  }
}

const STATUS_TEXT = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
  408: 'Request Timeout', 413: 'Payload Too Large', 415: 'Unsupported Media Type', 429: 'Too Many Requests',
  500: 'Internal Server Error', 503: 'Service Unavailable',
};

const defaultCode = (status) => (STATUS_TEXT[status] ?? 'Error').toLowerCase().replace(/\s+/g, '_');

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Хочет ли клиент JSON: пути /api/* и заголовок Accept, где JSON встречается раньше HTML (q-значения не учитываются). */
export function wantsJson(req, pathname = req.url) {
  if (pathname.startsWith('/api/') || pathname === '/api') return true;
  const accept = String(req.headers.accept ?? '');
  const json = accept.indexOf('application/json');
  const html = accept.indexOf('text/html');
  return json >= 0 && (html < 0 || json < html);
}

/**
 * Отправляет ответ об ошибке. Любое исключение, не являющееся HttpError, превращается в 500
 * без раскрытия подробностей. Ответ об ошибке всегда с X-Robots-Tag: noindex.
 * Если заголовки уже отправлены, соединение просто закрывается.
 */
export function sendError(req, res, err, { pathname } = {}) {
  if (res.headersSent) { res.destroy(); return; }
  const http = err instanceof HttpError ? err : new HttpError(500);
  // Для 5xx клиенту уходит только стандартный текст статуса, подробности остаются в логе.
  const message = http.expose ? http.message : (STATUS_TEXT[http.status] ?? STATUS_TEXT[500]);
  const json = wantsJson(req, pathname);
  const body = json
    ? JSON.stringify({ error: { status: http.status, code: http.code, message } })
    : `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>${http.status} ${escapeHtml(STATUS_TEXT[http.status] ?? 'Error')}</title><h1>${http.status}</h1><p>${escapeHtml(message)}</p>`;
  res.writeHead(http.status, {
    ...http.headers,
    'Content-Type': json ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Robots-Tag': 'noindex',
    'Cache-Control': 'no-store',
    // Тело ошибки не читается клиентом после ответа на неполный запрос: закрываем соединение при 4xx/5xx без чтения тела.
    ...(http.status === 413 || http.status === 408 ? { Connection: 'close' } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}
