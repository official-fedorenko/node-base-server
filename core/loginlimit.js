// In-memory login attempt limit (reset on restart). There is no account lockout:
// otherwise someone else's account could be locked. Instead there is a per-(address, login) queue: each further failure
// pushes back the time when that pair accepts the next attempt, and parallel requests join that queue.
// An attempt counts as a failure right on entry; the login handler declares success explicitly (succeed()).
import { isIP } from 'node:net';
import { HttpError } from './errors.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Address key: IPv4 as is, IPv6 by the first 64 bits (a client usually has a whole /64 network). */
export function ipKey(ip) {
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(String(ip)); // IPv4 in hexadecimal notation
  if (mapped) { const hi = parseInt(mapped[1], 16); const lo = parseInt(mapped[2], 16); return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  if (isIP(ip) !== 6) return ip;
  let [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail && ip.includes('::') ? tail.split(':') : [];
  if (!ip.includes('::') && h.length < 8) return ip; // non-standard notation: keep as is
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

export function createLoginLimiter({
  windowMs = 15 * 60_000, // window after which the counter is forgotten
  ipMax = 30, // failures from one address within the window before answering 429
  loginFree = 2, // this many consecutive failures per login without delay
  delayStep = 500, // interval increase between attempts for each further failure
  delayMax = 8000, // cap on the interval between attempts of one login
  maxWait = 20_000, // we do not wait in the login queue longer than this: answer 429 (stay within requestTimeout)
  maxEntries = 10_000,
  now = Date.now,
} = {}) {
  const ips = new Map(); // address key -> { n, at }
  const logins = new Map(); // login -> { n, at, nextAt }

  function touch(map, key, t, fresh) {
    let e = map.get(key);
    if (!e || (t - e.at > windowMs && (e.nextAt ?? 0) <= t)) e = fresh();
    map.delete(key); // refresh insertion order: old entries are evicted first
    map.set(key, e);
    if (map.size > maxEntries) map.delete(map.keys().next().value);
    return e;
  }
  const tooMany = (retry) => new HttpError(429, 'Too many login attempts', { headers: { 'Retry-After': String(Math.max(1, Math.ceil(retry / 1000))) } });

  return {
    /** Before reading the body. Throws 429 if the address has used up its limit. */
    begin(ip) {
      const t = now();
      const e = touch(ips, ipKey(ip), t, () => ({ n: 0, at: t }));
      if (e.n >= ipMax) throw tooMany(windowMs - (t - e.at));
      e.n++;
      e.at = t;
      let le = null;
      let done = false;
      return {
        /** After reading the body: waits its turn for the login. */
        async login(name) {
          // Keyed by (address, login): a delay keyed by the login alone lets anyone from anywhere keep
          // someone else's login permanently slowed, which is a lockout in all but name.
          const key = `${ipKey(ip)}|${String(name ?? '').trim().toLowerCase().slice(0, 100)}`;
          const t2 = now();
          le = touch(logins, key, t2, () => ({ n: 0, at: t2, nextAt: 0 }));
          const start = Math.max(t2, le.nextAt);
          if (start - t2 > maxWait) throw tooMany(start - t2);
          le.n++;
          le.at = t2;
          const spacing = le.n > loginFree ? Math.min((le.n - loginFree) * delayStep, delayMax) : 0;
          le.nextAt = start + spacing;
          if (start > t2) await sleep(start - t2);
        },
        /** Successful login: the login queue is reset, the address gets one attempt back. */
        succeed() {
          if (done) return;
          done = true;
          if (le) { le.n = 0; le.nextAt = 0; }
          if (e.n > 0) e.n--;
        },
      };
    },
  };
}
