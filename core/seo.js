// SEO: <head> (title, description, canonical, hreflang), robots.txt, sitemap.xml.
import { escapeHtml } from './template.js';
import { localizedPath } from './lang.js';

const MAX_URLS = 50_000; // лимит протокола sitemap
const MAX_BYTES = 45 * 1024 * 1024; // запас до лимита 50 МБ
const PATH_RE = /^\/[^\s\\<>"'`]*$/;
const PROVIDER_TIMEOUT_MS = 10_000;
const LASTMOD_RE = /^\d{4}-\d{2}-\d{2}(?:T[0-9:.+Z-]+)?$/;

const xmlEscape = escapeHtml;
const absolute = (config, path) => config.siteUrl + path;

/** Языки, на которых существует страница (по умолчанию все). */
const pageLangs = (config, langs) => (langs ?? config.langs).filter((l) => config.langs.includes(l));

/**
 * HTML для {{head}}: title, description, canonical и hreflang (для страниц с языковым префиксом).
 * page: { lang, path (без префикса), title, description, langs (необязательно: языки страницы), localized (false для lang:false) }
 */
export function buildHead(config, page) {
  const parts = [];
  const text = (v) => (typeof v === 'string' && v ? v : '');
  if (text(page.title)) parts.push(`<title>${escapeHtml(page.title)}</title>`);
  if (text(page.description)) parts.push(`<meta name="description" content="${escapeHtml(page.description)}">`);
  const localized = page.localized !== false && config.multiLang;
  const own = localized ? localizedPath(config, page.lang, page.path) : page.path;
  parts.push(`<link rel="canonical" href="${escapeHtml(absolute(config, own))}">`);
  if (localized) {
    const langs = pageLangs(config, page.langs);
    for (const l of langs) {
      parts.push(`<link rel="alternate" hreflang="${l}" href="${escapeHtml(absolute(config, localizedPath(config, l, page.path)))}">`);
    }
    if (langs.includes(config.defaultLang)) {
      parts.push(`<link rel="alternate" hreflang="x-default" href="${escapeHtml(absolute(config, localizedPath(config, config.defaultLang, page.path)))}">`);
    }
  }
  return parts.join('\n');
}

/** Disallow только для путей, которые не должны даже сканироваться; закрытые разделы закрыты X-Robots-Tag. */
export function robotsTxt(config) {
  return `User-agent: *\nDisallow: /api/\n\nSitemap: ${absolute(config, '/sitemap.xml')}\n`;
}

function withTimeout(value, ms) {
  let timer;
  return Promise.race([Promise.resolve(value), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('таймаут провайдера')), ms); })]).finally(() => clearTimeout(timer));
}

/** Записи sitemap из маршрутов с флагом public и провайдеров. Запись: { path, langs?, lastmod? }. */
export async function collectEntries(config, routes, providers, log) {
  const entries = routes
    .filter((r) => r.options.public)
    .map((r) => ({ path: r.path, langs: r.options.langs }));
  for (const provider of providers) {
    try {
      const got = [];
      for (const e of (await withTimeout(provider(), PROVIDER_TIMEOUT_MS)) ?? []) {
        if (!e || typeof e.path !== 'string' || !PATH_RE.test(e.path) || e.path.startsWith('//')) throw new Error(`недопустимый путь «${String(e?.path).slice(0, 60)}»`);
        if (e.lastmod !== undefined && !LASTMOD_RE.test(e.lastmod)) throw new Error(`недопустимый lastmod «${String(e.lastmod).slice(0, 40)}»`);
        got.push({ path: e.path.replace(/[^\x00-\x7f]+/g, encodeURIComponent), langs: e.langs, lastmod: e.lastmod });
      }
      entries.push(...got); // запись провайдера принимается целиком или не принимается
    } catch (err) {
      log?.error(`sitemap: провайдер пропущен: ${err.message}`);
    }
  }
  return entries;
}

function urlXml(config, entry, lang, langs) {
  const loc = absolute(config, localizedPath(config, lang, entry.path));
  let xml = `<url><loc>${xmlEscape(loc)}</loc>`;
  if (config.multiLang) {
    for (const l of langs) xml += `<xhtml:link rel="alternate" hreflang="${l}" href="${xmlEscape(absolute(config, localizedPath(config, l, entry.path)))}"/>`;
    if (langs.includes(config.defaultLang)) {
      xml += `<xhtml:link rel="alternate" hreflang="x-default" href="${xmlEscape(absolute(config, localizedPath(config, config.defaultLang, entry.path)))}"/>`;
    }
  }
  if (entry.lastmod) xml += `<lastmod>${xmlEscape(entry.lastmod)}</lastmod>`;
  return `${xml}</url>`;
}

const HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';
const NS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"';

/**
 * Возвращает { files: [xml, ...], index: xml | null }. Если адресов больше 50 000 или файл больше лимита по размеру,
 * делается индекс sitemap.xml со списком /sitemap-1.xml, /sitemap-2.xml...
 */
export function buildSitemaps(config, entries) {
  const chunks = [];
  let current = [];
  let bytes = 0;
  for (const entry of entries) {
    const langs = pageLangs(config, entry.langs);
    for (const lang of config.multiLang ? langs : [config.defaultLang]) {
      const xml = urlXml(config, entry, lang, langs);
      const size = Buffer.byteLength(xml);
      if (current.length >= MAX_URLS || bytes + size > MAX_BYTES) { chunks.push(current); current = []; bytes = 0; }
      current.push(xml); bytes += size;
    }
  }
  chunks.push(current);
  const files = chunks.map((urls) => `${HEADER}<urlset ${NS}>${urls.join('')}</urlset>\n`);
  if (files.length === 1) return { files, index: null };
  const items = files.map((_, i) => `<sitemap><loc>${xmlEscape(absolute(config, `/sitemap-${i + 1}.xml`))}</loc></sitemap>`);
  return { files, index: `${HEADER}<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${items.join('')}</sitemapindex>\n` };
}
