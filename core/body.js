// Reading and parsing the request body: JSON and forms. The size limit is set per route (the bodyLimit option).
import { HttpError } from './errors.js';

export const DEFAULT_BODY_LIMIT = 100 * 1024; // small global limit, a route can raise it

/**
 * Reads the whole body into a Buffer. A limit overrun by Content-Length is answered immediately, without reading;
 * for chunked bodies reading stops as soon as more than the limit has accumulated. The body is not read to the end:
 * sendError closes the connection (Connection: close) on 413.
 */
export function readBody(req, limit = DEFAULT_BODY_LIMIT) {
  // The body has already been read (repeated call): the end and close events have passed, waiting for them is pointless.
  if (req.readableEnded) return Promise.resolve(Buffer.alloc(0));
  if (req.destroyed) return Promise.reject(new HttpError(400, 'Request aborted'));
  const header = req.headers['content-length'];
  if (header !== undefined) {
    if (!/^\d{1,15}$/.test(header)) return Promise.reject(new HttpError(400, 'Invalid Content-Length'));
    if (Number(header) > limit) return Promise.reject(new HttpError(413));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        cleanup();
        req.pause();
        reject(new HttpError(413));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    const onError = (err) => { cleanup(); reject(new HttpError(400, 'Error reading the request', { cause: err })); };
    const onClose = () => { cleanup(); reject(new HttpError(400, 'Request aborted')); };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose); // 'end' comes before 'close'; on a normal read cleanup has already run
  });
}

const mediaType = (req) => String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

/** Parses a form string into an object without a prototype; repeated keys are collected into an array. */
export function parseForm(text) {
  const out = Object.create(null);
  for (const [key, value] of new URLSearchParams(text)) {
    if (!(key in out)) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value); // push, not concat: concat on every repeat would give O(n²)
    else out[key] = [out[key], value];
  }
  return out;
}

/**
 * Reads and parses the body by Content-Type: application/json or application/x-www-form-urlencoded.
 * An empty body gives {}. Other types (including multipart) give 415: modules parse them themselves via readBody.
 * Compressed bodies (Content-Encoding) and encodings other than UTF-8 are not supported: 415.
 * JSON is accepted only as an object (not null, not an array, not a primitive); the __proto__ key is dropped.
 * Objects from a form and an empty body have no prototype, an object from JSON is a normal one: we do not call Object.prototype methods
 * (hasOwnProperty etc.) on the body; we use Object.hasOwn.
 * Early responses (415, 400) do not read the body: Node discards it itself with keep-alive, which is acceptable for the first version.
 */
export async function parseBody(req, limit = DEFAULT_BODY_LIMIT) {
  const type = mediaType(req);
  if (type && type !== 'application/json' && type !== 'application/x-www-form-urlencoded') {
    throw new HttpError(415);
  }
  const encoding = String(req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  if (encoding !== 'identity') throw new HttpError(415, 'Compressed request bodies are not supported');
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(String(req.headers['content-type'] ?? ''))?.[1];
  if (charset && charset.toLowerCase() !== 'utf-8' && charset.toLowerCase() !== 'utf8') {
    throw new HttpError(415, 'Only UTF-8 is supported');
  }
  const buf = await readBody(req, limit);
  if (!buf.length) return Object.create(null);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new HttpError(400, 'The request body is not UTF-8 encoded');
  }
  if (type === 'application/json') {
    let value;
    try {
      // The reviver removes the __proto__ key: Object.assign and [[Set]]-based merges would carry it into the prototype.
      value = JSON.parse(text, (k, v) => (k === '__proto__' ? undefined : v));
    } catch {
      throw new HttpError(400, 'Invalid JSON');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpError(400, 'A JSON object is expected');
    }
    return value;
  }
  if (!type) throw new HttpError(415, 'Content-Type is not specified');
  return parseForm(text);
}
