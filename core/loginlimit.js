// Лимит попыток входа в памяти (после перезапуска сбрасывается). Блокировки аккаунта нет:
// иначе чужой аккаунт можно заблокировать. Вместо неё очередь на логин: каждая следующая неудача
// отодвигает время, когда логин принимает следующую попытку, а параллельные запросы встают в эту очередь.
// Попытка засчитывается как неудача сразу при входе; успех объявляет обработчик входа явно (succeed()).
import { isIP } from 'node:net';
import { HttpError } from './errors.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ключ адреса: IPv4 как есть, IPv6 по первым 64 битам (у клиента обычно целая сеть /64). */
export function ipKey(ip) {
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(String(ip)); // IPv4 в шестнадцатеричной записи
  if (mapped) { const hi = parseInt(mapped[1], 16); const lo = parseInt(mapped[2], 16); return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  if (isIP(ip) !== 6) return ip;
  let [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail && ip.includes('::') ? tail.split(':') : [];
  if (!ip.includes('::') && h.length < 8) return ip; // нестандартная запись: оставляем как есть
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

export function createLoginLimiter({
  windowMs = 15 * 60_000, // окно, после которого счётчик забывается
  ipMax = 30, // неудач с одного адреса в окне до ответа 429
  loginFree = 2, // столько неудач по логину подряд без задержки
  delayStep = 500, // прирост интервала между попытками за каждую следующую неудачу
  delayMax = 8000, // потолок интервала между попытками одного логина
  maxWait = 20_000, // дольше этого в очереди логина не ждём: ответ 429 (укладываемся в requestTimeout)
  maxEntries = 10_000,
  now = Date.now,
} = {}) {
  const ips = new Map(); // ключ адреса -> { n, at }
  const logins = new Map(); // логин -> { n, at, nextAt }

  function touch(map, key, t, fresh) {
    let e = map.get(key);
    if (!e || (t - e.at > windowMs && (e.nextAt ?? 0) <= t)) e = fresh();
    map.delete(key); // обновляем порядок вставки: старые записи вытесняются первыми
    map.set(key, e);
    if (map.size > maxEntries) map.delete(map.keys().next().value);
    return e;
  }
  const tooMany = (retry) => new HttpError(429, 'Слишком много попыток входа', { headers: { 'Retry-After': String(Math.max(1, Math.ceil(retry / 1000))) } });

  return {
    /** До чтения тела. Бросает 429, если адрес исчерпал лимит. */
    begin(ip) {
      const t = now();
      const e = touch(ips, ipKey(ip), t, () => ({ n: 0, at: t }));
      if (e.n >= ipMax) throw tooMany(windowMs - (t - e.at));
      e.n++;
      e.at = t;
      let le = null;
      let done = false;
      return {
        /** После чтения тела: ждёт свою очередь по логину. */
        async login(name) {
          const key = String(name ?? '').trim().toLowerCase().slice(0, 100);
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
        /** Успешный вход: очередь логина сбрасывается, адрес получает назад одну попытку. */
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
