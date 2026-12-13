// Unified error format: the HttpError exception and sending the error response.

export class HttpError extends Error {
  constructor(status, message, { code, headers, cause } = {}) {
    if (!Number.isInteger(status) || status < 400 || status > 599) throw new RangeError(`HttpError: status ${status} is outside the range 400..599`);
    super(message ?? STATUS_TEXT[status] ?? 'Error', { cause });
    this.name = 'HttpError';
    this.status = status;
    this.code = code ?? defaultCode(status);
    this.headers = headers ?? {};
    this.expose = status < 500; // the 5xx text is not shown to the client
  }
}

const STATUS_TEXT = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
  408: 'Request Timeout', 413: 'Payload Too Large', 415: 'Unsupported Media Type', 429: 'Too Many Requests',
  500: 'Internal Server Error', 503: 'Service Unavailable',
};

const defaultCode = (status) => (STATUS_TEXT[status] ?? 'Error').toLowerCase().replace(/\s+/g, '_');

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Whether the client wants JSON: /api/* paths and an Accept header where JSON appears before HTML (q-values are ignored). */
export function wantsJson(req, pathname = req.url) {
  if (pathname.startsWith('/api/') || pathname === '/api') return true;
  const accept = String(req.headers.accept ?? '');
  const json = accept.indexOf('application/json');
  const html = accept.indexOf('text/html');
  return json >= 0 && (html < 0 || json < html);
}

/** The request announces a body (Content-Length > 0 or chunked) and it has not been read to the end. */
function hasUnreadBody(req) {
  if (req.readableEnded) return false;
  const h = req.headers ?? {};
  return Number(h['content-length']) > 0 || h['transfer-encoding'] !== undefined;
}

/**
 * Sends the error response. Any exception that is not an HttpError becomes a 500
 * without revealing details. An error response always carries X-Robots-Tag: noindex.
 * If the headers have already been sent, the connection is simply closed.
 */
export function sendError(req, res, err, { pathname } = {}) {
  if (res.headersSent) { res.destroy(); return; }
  const http = err instanceof HttpError ? err : new HttpError(500);
  // For 5xx only the standard status text goes to the client; the details stay in the log.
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
    // Closing is needed when the request body was not read (an early 401, 403, 429...): otherwise Node would drain it
    // on a keep-alive connection, letting a client push data for the whole request timeout. 413 and 408 always close.
    ...(http.status === 413 || http.status === 408 || hasUnreadBody(req) ? { Connection: 'close' } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}
