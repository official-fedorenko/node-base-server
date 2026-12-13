// Password hashing: asynchronous scrypt. String format: scrypt$log2N$r$p$salt_base64url$hash_base64url.
// One hash at N=2^17, r=8 takes 128 MiB, so only a limited number of hashes are computed at once,
// the rest wait in a queue (the queue length is limited too).
import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.js';

const SALT_LEN = 16;
const KEY_LEN = 64;
const MAX_PASSWORD_BYTES = 1024; // longer is not accepted: protection against expensive handling of huge bodies
const MAX_MEMORY = 256 * 1024 * 1024; // upper memory bound for one hash taken from a DB string
const MAX_LOG2N = 20;
const MAX_R = 16;
const MAX_P = 4;

const b64 = (buf) => buf.toString('base64url');
const unb64 = (s) => (/^[A-Za-z0-9_-]+$/.test(s) ? Buffer.from(s, 'base64url') : null);

function derive(password, salt, N, r, p, len) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, len, { N, r, p, maxmem: 128 * N * r * 2 + 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/**
 * Creates a hasher. Parameters: log2N (default 17), r, p, concurrency (simultaneous hashes), maxQueue (queue length).
 * Returns { hash(password), verify(password, stored), needsRehash(stored) }.
 */
export function createPasswordHasher({ log2N = 17, r = 8, p = 1, concurrency = 2, maxQueue = 64 } = {}) {
  let running = 0;
  let dummy = null;
  const waiting = [];

  function slot() {
    if (running < concurrency) { running++; return Promise.resolve(); }
    if (waiting.length >= maxQueue) throw new HttpError(503, 'Server is busy, try again later', { headers: { 'Retry-After': '5' } });
    return new Promise((resolve) => waiting.push(resolve));
  }
  function release() {
    const next = waiting.shift();
    if (next) next(); else running--;
  }
  async function limited(fn) {
    await slot();
    try { return await fn(); } finally { release(); }
  }

  const check = (password) => {
    if (typeof password !== 'string' || !password) throw new HttpError(400, 'Password is not set');
    if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) throw new HttpError(400, `Password is longer than ${MAX_PASSWORD_BYTES} bytes`);
  };

  const api = {
    async hash(password) {
      check(password);
      const salt = randomBytes(SALT_LEN);
      const key = await limited(() => derive(password.normalize('NFKC'), salt, 2 ** log2N, r, p, KEY_LEN));
      return `scrypt$${log2N}$${r}$${p}$${b64(salt)}$${b64(key)}`;
    },

    /** Password check: false on any mismatch or a corrupted string; exceptions only for a busy server. */
    async verify(password, stored) {
      if (typeof password !== 'string' || !password || Buffer.byteLength(password) > MAX_PASSWORD_BYTES) return false;
      dummyParsed().catch(() => {}); // the dummy hash is prepared in advance so the first check does not give itself away by timing
      const parsed = parse(stored);
      if (!parsed) {
        // No record or it is corrupted: run scrypt idle so the response time does not reveal that the user is missing.
        const d = await dummyParsed();
        await limited(() => derive(password.normalize('NFKC'), d.salt, d.N, d.r, d.p, d.key.length));
        return false;
      }
      const key = await limited(() => derive(password.normalize('NFKC'), parsed.salt, parsed.N, parsed.r, parsed.p, parsed.key.length));
      return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
    },

    /** Whether the hash should be recomputed with the current parameters (after a settings change). */
    needsRehash(stored) {
      const parsed = parse(stored);
      return !parsed || parsed.log2N !== log2N || parsed.r !== r || parsed.p !== p;
    },
  };
  return api;

  async function dummyParsed() {
    // A failed first hash (queue full, error) must not be cached, or every later lookup of a missing user would fail.
    dummy ??= api.hash(randomBytes(12).toString('hex')).then(parse).catch((e) => { dummy = null; throw e; });
    return dummy;
  }

  function parse(stored) {
    if (typeof stored !== 'string' || stored.length > 400) return null;
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
    const [l, rr, pp] = parts.slice(1, 4).map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : NaN));
    if (!(l >= 10 && l <= MAX_LOG2N) || !(rr >= 1 && rr <= MAX_R) || !(pp >= 1 && pp <= MAX_P)) return null;
    if (128 * 2 ** l * rr > MAX_MEMORY) return null; // a forged record must not eat the server memory
    const salt = unb64(parts[4]);
    const key = unb64(parts[5]);
    if (!salt || !key || salt.length < 8 || key.length < 16 || key.length > 128) return null;
    return { log2N: l, N: 2 ** l, r: rr, p: pp, salt, key };
  }
}
