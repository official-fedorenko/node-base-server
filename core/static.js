// Раздача файлов из public/ с защитой от выхода за пределы папки.
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream';
import { realpath, stat } from 'node:fs/promises';
import { join, extname, sep } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// Зарезервированные имена устройств Windows: CON, CON.txt, com1.x и т.д.
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)[ .]*(\..*)?$/i;

// Ошибки файловой системы, которые для клиента равны «файла нет» (EBUSY: файл занят на Windows).
const NOT_FOUND = new Set(['ENOENT', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG', 'ELOOP', 'EACCES', 'EPERM', 'EBUSY']);

/**
 * Превращает URL-путь в список безопасных сегментов или null, если путь подозрительный.
 * Запрещено: битое %-кодирование, нулевой байт и управляющие символы, «\», «:», пустые сегменты,
 * «.», «..», сегменты на точку (скрытые файлы, .env) и с точкой или пробелом в конце (Windows их отбрасывает),
 * имена устройств Windows.
 */
export function safeSegments(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (!decoded.startsWith('/') || /[\u0000-\u001f\u007f\\:*?"<>|]/.test(decoded)) return null;
  const segments = decoded.slice(1).split('/');
  return segmentsAllowed(segments) ? segments : null;
}

// Те же правила для запрошенных сегментов и для реального пути после realpath
// (иначе короткое имя 8.3, например ENV~1, обошло бы запрет на .env).
export function segmentsAllowed(segments) {
  return segments.every((seg) => seg && !seg.startsWith('.') && !/[. ]$/.test(seg) && !RESERVED.test(seg));
}

/**
 * Возвращает обработчик (req, res, pathname) => Promise<boolean>: true, если ответ отправлен
 * (файл или 304), false, если это не статика (сервер ответит 404). Только GET и HEAD.
 */
export function createStatic(publicDir, { cache = false } = {}) {
  let rootReal;
  const cacheControl = cache ? 'public, max-age=3600' : 'no-cache';

  return async function serve(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const segments = safeSegments(pathname);
    if (!segments) return false;
    try {
      rootReal ??= await realpath(publicDir);
      // realpath раскрывает символьные ссылки: ссылка наружу не пройдёт проверку префикса.
      const file = await realpath(join(rootReal, ...segments));
      if (!file.startsWith(rootReal + sep)) return false;
      if (!segmentsAllowed(file.slice(rootReal.length + 1).split(sep))) return false;
      const st = await stat(file);
      if (!st.isFile()) return false;

      const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      const headers = {
        'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': st.size,
        'Last-Modified': st.mtime.toUTCString(),
        ETag: etag,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
      };
      // Условные запросы упрощены: сравнивается один тег целиком, If-Modified-Since не учитывается.
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
        res.end();
        return true;
      }
      if (res.destroyed) return true; // клиент оборвал соединение, пока мы ждали диск
      res.writeHead(200, headers);
      if (req.method === 'HEAD') { res.end(); return true; }
      // pipeline закрывает и поток файла, и ответ при ошибке или обрыве клиента.
      await new Promise((resolve) => pipeline(createReadStream(file), res, () => resolve()));
      return true;
    } catch (err) {
      if (NOT_FOUND.has(err.code)) return false;
      throw err;
    }
  };
}
