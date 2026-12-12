// Shared checks of the auth module (pages, setup hook, passwd command).
const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const MIN_PASSWORD = 8;
export const MAX_PASSWORD_BYTES = 1024;

/** The login is lowercased and trimmed. Returns a string, or null if the login is not allowed. */
export function normalizeLogin(value) {
  if (typeof value !== 'string') return null;
  const login = value.trim().toLowerCase();
  return LOGIN_RE.test(login) ? login : null;
}

/** Returns a password error code, or null if the password is acceptable. */
export function passwordProblem(password) {
  if (typeof password !== 'string') return 'short';
  if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) return 'long';
  if ([...password].length < MIN_PASSWORD) return 'short';
  return null;
}

/**
 * Return address after login: only a path inside the site. Anything suspicious is replaced with "/":
 * "//host", "/\host", control characters and spaces, foreign schemes, too long.
 */
export function safeNext(value) {
  if (typeof value !== 'string' || value.length > 500) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  if (/[\u0000- \u007f-\u009f\\]/.test(value)) return '/';
  try {
    const u = new URL(value, 'http://x.invalid');
    if (u.origin !== 'http://x.invalid') return '/';
  } catch { return '/'; }
  return value;
}
