// Serving files from public/ with protection against escaping the folder.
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

// Reserved Windows device names: CON, CON.txt, com1.x, etc.
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)[ .]*(\..*)?$/i;

// File system errors that mean "no such file" for the client (EBUSY: the file is busy on Windows).
const NOT_FOUND = new Set(['ENOENT', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG', 'ELOOP', 'EACCES', 'EPERM', 'EBUSY']);

/**
 * Turns a URL path into a list of safe segments, or null if the path is suspicious.
 * Forbidden: broken %-encoding, a null byte and control characters, "\", ":", empty segments,
 * ".", "..", segments starting with a dot (hidden files, .env) and ending with a dot or space (Windows drops them),
 * Windows device names.
 */
export function safeSegments(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (!decoded.startsWith('/') || /[\u0000-\u001f\u007f\\:*?"<>|]/.test(decoded)) return null;
  const segments = decoded.slice(1).split('/');
  return segmentsAllowed(segments) ? segments : null;
}

// The same rules for the requested segments and for the real path after realpath
// (otherwise a short 8.3 name, for example ENV~1, would bypass the ban on .env).
export function segmentsAllowed(segments) {
  return segments.every((seg) => seg && !seg.startsWith('.') && !/[. ]$/.test(seg) && !RESERVED.test(seg));
}

/** If-None-Match: "*", or a comma-separated list of tags; the W/ prefix is ignored (weak comparison). */
export function etagMatches(header, etag) {
  if (typeof header !== 'string') return false;
  if (header.trim() === '*') return true;
  const bare = (t) => t.trim().replace(/^W\//, '');
  return header.split(',').some((t) => bare(t) === bare(etag));
}

/**
 * Returns a handler (req, res, pathname) => Promise<boolean>: true if the response was sent
 * (a file or 304), false if it is not a static file (the server will answer 404). GET and HEAD only.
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
      // realpath resolves symbolic links: a link pointing outside will not pass the prefix check.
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
      // An SVG opened directly runs in the site's origin: sandbox it, so any script inside it is inert (<img> use is unaffected).
      if (extname(file).toLowerCase() === '.svg') headers['Content-Security-Policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
      // Conditional requests: If-None-Match may be a list or *, compared weakly; If-Modified-Since is ignored.
      if (etagMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
        res.end();
        return true;
      }
      if (res.destroyed) return true; // the client dropped the connection while we waited for the disk
      res.writeHead(200, headers);
      if (req.method === 'HEAD') { res.end(); return true; }
      // pipeline closes both the file stream and the response on an error or a client disconnect.
      await new Promise((resolve) => pipeline(createReadStream(file), res, () => resolve()));
      return true;
    } catch (err) {
      if (NOT_FOUND.has(err.code)) return false;
      throw err;
    }
  };
}
