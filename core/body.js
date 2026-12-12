// Чтение и разбор тела запроса: JSON и формы. Лимит размера задаётся для маршрута (опция bodyLimit).
import { HttpError } from './errors.js';

export const DEFAULT_BODY_LIMIT = 100 * 1024; // глобальный небольшой лимит, маршрут может увеличить

/**
 * Читает тело целиком в Buffer. Превышение лимита по Content-Length отвечается сразу, без чтения;
 * для chunked чтение обрывается, как только набралось больше лимита. Тело не дочитывается:
 * sendError закрывает соединение (Connection: close) на 413.
 */
export function readBody(req, limit = DEFAULT_BODY_LIMIT) {
  // Тело уже прочитано (повторный вызов): события end и close прошли, ждать их бесполезно.
  if (req.readableEnded) return Promise.resolve(Buffer.alloc(0));
  if (req.destroyed) return Promise.reject(new HttpError(400, 'Запрос оборван'));
  const header = req.headers['content-length'];
  if (header !== undefined) {
    if (!/^\d{1,15}$/.test(header)) return Promise.reject(new HttpError(400, 'Некорректный Content-Length'));
    if (Number(header) > limit) return Promise.reject(new HttpError(413));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        cleanup();
        req.pause();
        reject(new HttpError(413));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    const onError = (err) => { cleanup(); reject(new HttpError(400, 'Ошибка чтения запроса', { cause: err })); };
    const onClose = () => { cleanup(); reject(new HttpError(400, 'Запрос оборван')); };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose); // 'end' приходит раньше 'close', при нормальном чтении cleanup уже сработал
  });
}

const mediaType = (req) => String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

/** Разбор строки формы в объект без прототипа; повторяющиеся ключи собираются в массив. */
export function parseForm(text) {
  const out = Object.create(null);
  for (const [key, value] of new URLSearchParams(text)) {
    if (!(key in out)) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value); // push, а не concat: concat на каждом повторе дал бы O(n²)
    else out[key] = [out[key], value];
  }
  return out;
}

/**
 * Читает и разбирает тело по Content-Type: application/json или application/x-www-form-urlencoded.
 * Пустое тело даёт {}. Другие типы (в том числе multipart) дают 415: их разбирают модули сами через readBody.
 * Сжатые тела (Content-Encoding) и кодировки кроме UTF-8 не поддерживаются: 415.
 * JSON принимается только как объект (не null, не массив, не примитив), ключ __proto__ отбрасывается.
 * Объекты из формы и пустое тело без прототипа, объект из JSON обычный: методы Object.prototype
 * (hasOwnProperty и т.п.) на теле не вызываем, используем Object.hasOwn.
 * Ранние ответы (415, 400) тело не читают: Node сам его сбрасывает при keep-alive, для первой версии это допустимо.
 */
export async function parseBody(req, limit = DEFAULT_BODY_LIMIT) {
  const type = mediaType(req);
  if (type && type !== 'application/json' && type !== 'application/x-www-form-urlencoded') {
    throw new HttpError(415);
  }
  const encoding = String(req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  if (encoding !== 'identity') throw new HttpError(415, 'Сжатые тела запросов не поддерживаются');
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(String(req.headers['content-type'] ?? ''))?.[1];
  if (charset && charset.toLowerCase() !== 'utf-8' && charset.toLowerCase() !== 'utf8') {
    throw new HttpError(415, 'Поддерживается только UTF-8');
  }
  const buf = await readBody(req, limit);
  if (!buf.length) return Object.create(null);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new HttpError(400, 'Тело запроса не в кодировке UTF-8');
  }
  if (type === 'application/json') {
    let value;
    try {
      // Ревайвер убирает ключ __proto__: Object.assign и merge по [[Set]] протащили бы его в прототип.
      value = JSON.parse(text, (k, v) => (k === '__proto__' ? undefined : v));
    } catch {
      throw new HttpError(400, 'Некорректный JSON');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpError(400, 'Ожидается JSON-объект');
    }
    return value;
  }
  if (!type) throw new HttpError(415, 'Не указан Content-Type');
  return parseForm(text);
}
