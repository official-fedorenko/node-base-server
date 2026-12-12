// Общие проверки модуля auth (страницы, хук установки, команда passwd).
const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const MIN_PASSWORD = 8;
export const MAX_PASSWORD_BYTES = 1024;

/** Логин приводится к нижнему регистру и обрезается по краям. Возвращает строку или null, если логин недопустим. */
export function normalizeLogin(value) {
  if (typeof value !== 'string') return null;
  const login = value.trim().toLowerCase();
  return LOGIN_RE.test(login) ? login : null;
}

/** Возвращает код ошибки пароля или null, если пароль подходит. */
export function passwordProblem(password) {
  if (typeof password !== 'string') return 'short';
  if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) return 'long';
  if ([...password].length < MIN_PASSWORD) return 'short';
  return null;
}

/**
 * Адрес возврата после входа: только путь внутри сайта. Всё подозрительное заменяется на «/»:
 * «//хост», «/\хост», управляющие символы и пробелы, чужие схемы, слишком длинное.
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
