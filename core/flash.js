// Notifications ("toasts"): short system messages shown over the page (bottom right in the stock theme), never in the page flow.
// Three ways to raise one, all ending up in the template context as `toasts` (a list of {type, text}):
//   - res.flash(type, key, params): survives a redirect (POST, then 303): a signed one-time cookie, translated when the next page renders;
//   - data.toasts: [{type, text}] passed to app.render;
//   - data.message (+ messageOk / messageBad): the older pattern of the modules; the core turns it into a toast.
// The layout of a theme shows them with {{> toasts}}. Types: ok, error, info.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const TOAST_TYPES = new Set(['ok', 'error', 'info']);
export const FLASH_COOKIE = 'flash';
const KEY_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_TOASTS = 5;
const MAX_TEXT = 300;

export function createFlash(secret) {
  const mac = (body) => createHmac('sha256', `flash|${secret}`).update(body).digest('base64url');

  /** Cookie value for a message: {type, key, params} signed so that nobody can make the site say something else. */
  function seal({ type, key, params }) {
    if (!TOAST_TYPES.has(type)) throw new Error('flash: type must be ok, error or info');
    if (!KEY_RE.test(String(key))) throw new Error('flash: invalid dictionary key');
    const clean = {};
    for (const [k, v] of Object.entries(params ?? {})) {
      if (/^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(k) && (typeof v === 'string' || typeof v === 'number')) clean[k] = String(v).slice(0, 100);
    }
    const body = Buffer.from(JSON.stringify({ t: type, k: String(key), p: clean }), 'utf8').toString('base64url');
    return `${body}.${mac(body)}`;
  }

  /** The opposite; null for anything that is not ours or was changed. */
  function open(value) {
    if (typeof value !== 'string' || value.length > 1000) return null;
    const dot = value.indexOf('.');
    if (dot < 1) return null;
    const body = value.slice(0, dot);
    const given = Buffer.from(value.slice(dot + 1));
    const expected = Buffer.from(mac(body));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (!TOAST_TYPES.has(o.t) || !KEY_RE.test(String(o.k))) return null;
      return { type: o.t, key: o.k, params: o.p && typeof o.p === 'object' ? o.p : {} };
    } catch { return null; }
  }

  return { seal, open };
}

/** The list for the template context from the sources above; every text is plain text (the template escapes it). */
export function collectToasts({ flashed, data }) {
  const list = [];
  const add = (type, text) => {
    text = String(text ?? '').slice(0, MAX_TEXT);
    if (text && TOAST_TYPES.has(type) && list.length < MAX_TOASTS) list.push({ type, text });
  };
  if (flashed) add(flashed.type, flashed.text);
  if (Array.isArray(data.toasts)) for (const t of data.toasts) if (t && typeof t === 'object') add(t.type, t.text);
  if (data.message) add(data.messageBad ? 'error' : data.messageOk ? 'ok' : 'info', data.message);
  return list;
}
