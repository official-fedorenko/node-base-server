import { isIP } from 'node:net';

// Сведения о запросе, зависящие от прокси: адрес клиента и признак HTTPS.
// X-Forwarded-* учитываются только при TRUST_PROXY > 0, и берётся N-й элемент справа:
// левые элементы клиент может подделать, правые добавили свои прокси.

const splitList = (value) => String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

function fromRight(header, n) {
  const parts = splitList(header);
  return parts.length >= n ? parts[parts.length - n] : undefined;
}

/** Адрес клиента. Без доверенных прокси это адрес сокета. */
export function clientIp(req, config) {
  let ip;
  if (config.trustProxy > 0) ip = fromRight(req.headers['x-forwarded-for'], config.trustProxy);
  ip = ip?.replace(/^\[(.+)\](?::\d+)?$/, '$1').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1').replace(/^::ffff:/i, ''); // прокси иногда дописывают порт
  if (!ip || !isIP(ip)) ip = (req.socket?.remoteAddress ?? '').replace(/^::ffff:/i, ''); // мусор из заголовка не доверяем
  return ip.slice(0, 64);
}

/** Пришёл ли запрос по HTTPS: COOKIE_SECURE важнее, затем X-Forwarded-Proto (только при TRUST_PROXY), затем сокет. */
export function isSecure(req, config) {
  if (config.cookieSecure !== null) return config.cookieSecure;
  if (config.trustProxy > 0) {
    const proto = fromRight(req.headers['x-forwarded-proto'], config.trustProxy) ?? splitList(req.headers['x-forwarded-proto'])[0];
    if (proto) return proto.toLowerCase() === 'https';
  }
  return Boolean(req.socket?.encrypted);
}
