import { isIP } from 'node:net';

// Request details that depend on the proxy: client address and the HTTPS flag.
// X-Forwarded-* is honored only when TRUST_PROXY > 0, and the N-th element from the right is taken:
// the client can forge the left elements; the right ones were added by our proxies.

const splitList = (value) => String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

function fromRight(header, n) {
  const parts = splitList(header);
  return parts.length >= n ? parts[parts.length - n] : undefined;
}

/** Client address. Without trusted proxies this is the socket address. */
export function clientIp(req, config) {
  let ip;
  if (config.trustProxy > 0) ip = fromRight(req.headers['x-forwarded-for'], config.trustProxy);
  ip = ip?.replace(/^\[(.+)\](?::\d+)?$/, '$1').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1').replace(/^::ffff:/i, ''); // proxies sometimes append a port
  if (!ip || !isIP(ip)) ip = (req.socket?.remoteAddress ?? '').replace(/^::ffff:/i, ''); // we do not trust garbage from the header
  return ip.slice(0, 64);
}

/** Whether the request came over HTTPS: COOKIE_SECURE wins, then X-Forwarded-Proto (only with TRUST_PROXY), then the socket. */
export function isSecure(req, config) {
  if (config.cookieSecure !== null) return config.cookieSecure;
  if (config.trustProxy > 0) {
    const proto = fromRight(req.headers['x-forwarded-proto'], config.trustProxy) ?? splitList(req.headers['x-forwarded-proto'])[0];
    if (proto) return proto.toLowerCase() === 'https';
  }
  return Boolean(req.socket?.encrypted);
}
