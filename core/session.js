// Сессии: случайный токен в cookie, в базе только его хэш. Срок жизни фиксированный (SESSION_TTL).
import { randomBytes, createHmac } from 'node:crypto';
import { cookieValue } from './lang.js';
import { isSecure } from './request.js';

export const SESSION_COOKIE = 'sid';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const PURGE_EVERY_MS = 10 * 60_000;

export function createSessions({ db, config }) {
  const key = config.sessionSecret || 'dev-only-session-key';
  const hashToken = (token) => createHmac('sha256', key).update(token).digest('hex');
  let lastPurge = 0;

  function cookieHeader(req, value, maxAge) {
    const parts = [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
    if (isSecure(req, config)) parts.push('Secure');
    return parts.join('; ');
  }

  async function purge(now) {
    if (now - lastPurge < PURGE_EVERY_MS) return;
    lastPurge = now;
    await db.sqlite.run('DELETE FROM sessions WHERE expires_at <= ?', [now]);
  }

  const tokenOf = (req) => {
    const t = cookieValue(req.headers.cookie, SESSION_COOKIE);
    return t && TOKEN_RE.test(t) ? t : null;
  };

  const api = {
    /** Текущая сессия запроса { userId, createdAt, expiresAt } или null. Результат запоминается в req. */
    getSession(req) {
      if (req._sessionPromise) return req._sessionPromise;
      const token = tokenOf(req);
      req._sessionPromise = (async () => {
        if (!token) return null;
        const row = await db.sqlite.get('SELECT user_id, created_at, expires_at FROM sessions WHERE token_hash = ?', [hashToken(token)]);
        if (!row || row.expires_at <= Date.now() || row.user_id == null) return null;
        return { userId: row.user_id, createdAt: row.created_at, expiresAt: row.expires_at };
      })();
      return req._sessionPromise;
    },

    /** Вход: новый токен всегда (защита от фиксации), старая сессия этого браузера удаляется. */
    async createSession(req, res, userId) {
      if (!Number.isSafeInteger(userId)) throw new TypeError('createSession: userId должен быть целым числом');
      const now = Date.now();
      const old = tokenOf(req);
      if (old) await db.sqlite.run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(old)]);
      const token = randomBytes(32).toString('base64url');
      await db.sqlite.run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [hashToken(token), userId, now, now + config.sessionTtl * 1000]);
      res.appendHeader('Set-Cookie', cookieHeader(req, token, config.sessionTtl));
      req._sessionPromise = Promise.resolve({ userId, createdAt: now, expiresAt: now + config.sessionTtl * 1000 });
      req._user = undefined;
      purge(now).catch(() => {}); // уборка просроченных не должна ломать вход
      return req._sessionPromise;
    },

    /** Выход: удаляет сессию и сбрасывает cookie. */
    async destroySession(req, res) {
      const token = tokenOf(req);
      if (token) await db.sqlite.run('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
      res.appendHeader('Set-Cookie', cookieHeader(req, '', 0));
      req._sessionPromise = Promise.resolve(null);
      req._user = null;
    },

    /** Закрывает все сессии пользователя (блокировка, удаление, смена пароля). exceptReq оставляет текущую. */
    async destroyUserSessions(userId, exceptReq) {
      const keep = exceptReq ? tokenOf(exceptReq) : null;
      if (keep) await db.sqlite.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', [userId, hashToken(keep)]);
      else await db.sqlite.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
    },
  };
  return api;
}
