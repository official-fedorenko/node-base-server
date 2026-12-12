// Хэширование паролей: асинхронный scrypt. Формат строки: scrypt$log2N$r$p$соль_base64url$хэш_base64url.
// Один хэш при N=2^17, r=8 занимает 128 МиБ, поэтому одновременно считается ограниченное число хэшей,
// остальные ждут в очереди (длина очереди тоже ограничена).
import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.js';

const SALT_LEN = 16;
const KEY_LEN = 64;
const MAX_PASSWORD_BYTES = 1024; // длиннее не принимаем: защита от дорогого разбора огромных тел
const MAX_MEMORY = 256 * 1024 * 1024; // верхняя граница памяти одного хэша из строки в БД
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
 * Создаёт хэшер. Параметры: log2N (по умолчанию 17), r, p, concurrency (одновременных хэшей), maxQueue (длина очереди).
 * Возвращает { hash(password), verify(password, stored), needsRehash(stored) }.
 */
export function createPasswordHasher({ log2N = 17, r = 8, p = 1, concurrency = 2, maxQueue = 64 } = {}) {
  let running = 0;
  let dummy = null;
  const waiting = [];

  function slot() {
    if (running < concurrency) { running++; return Promise.resolve(); }
    if (waiting.length >= maxQueue) throw new HttpError(503, 'Сервер занят, повторите попытку позже', { headers: { 'Retry-After': '5' } });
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
    if (typeof password !== 'string' || !password) throw new HttpError(400, 'Пароль не задан');
    if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) throw new HttpError(400, `Пароль длиннее ${MAX_PASSWORD_BYTES} байт`);
  };

  const api = {
    async hash(password) {
      check(password);
      const salt = randomBytes(SALT_LEN);
      const key = await limited(() => derive(password.normalize('NFKC'), salt, 2 ** log2N, r, p, KEY_LEN));
      return `scrypt$${log2N}$${r}$${p}$${b64(salt)}$${b64(key)}`;
    },

    /** Проверка пароля: false при любом несоответствии и при испорченной строке, исключения только про занятость сервера. */
    async verify(password, stored) {
      if (typeof password !== 'string' || !password || Buffer.byteLength(password) > MAX_PASSWORD_BYTES) return false;
      dummyParsed().catch(() => {}); // фиктивный хэш готовится заранее, чтобы первая проверка не выдавала себя временем
      const parsed = parse(stored);
      if (!parsed) {
        // Нет записи или она испорчена: считаем scrypt вхолостую, чтобы время ответа не выдавало, что пользователя нет.
        const d = await dummyParsed();
        await limited(() => derive(password.normalize('NFKC'), d.salt, d.N, d.r, d.p, d.key.length));
        return false;
      }
      const key = await limited(() => derive(password.normalize('NFKC'), parsed.salt, parsed.N, parsed.r, parsed.p, parsed.key.length));
      return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
    },

    /** Пора ли пересчитать хэш с текущими параметрами (после смены настроек). */
    needsRehash(stored) {
      const parsed = parse(stored);
      return !parsed || parsed.log2N !== log2N || parsed.r !== r || parsed.p !== p;
    },
  };
  return api;

  async function dummyParsed() {
    dummy ??= api.hash(randomBytes(12).toString('hex')).then(parse);
    return dummy;
  }

  function parse(stored) {
    if (typeof stored !== 'string' || stored.length > 400) return null;
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
    const [l, rr, pp] = parts.slice(1, 4).map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : NaN));
    if (!(l >= 10 && l <= MAX_LOG2N) || !(rr >= 1 && rr <= MAX_R) || !(pp >= 1 && pp <= MAX_P)) return null;
    if (128 * 2 ** l * rr > MAX_MEMORY) return null; // подделанная запись не должна съесть память сервера
    const salt = unb64(parts[4]);
    const key = unb64(parts[5]);
    if (!salt || !key || salt.length < 8 || key.length < 16 || key.length > 128) return null;
    return { log2N: l, N: 2 ** l, r: rr, p: pp, salt, key };
  }
}
