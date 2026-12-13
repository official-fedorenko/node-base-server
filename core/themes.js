// Themes: the look of the site and of the admin. A theme is a folder themes/<name>/ with theme.json, views/ (layouts,
// partials, pages; any module view can be overridden by a file with the same name) and public/ (css, images, served at
// /themes/<name>/...). A theme is data and templates only: no server code is ever executed.
// Two slots, "site" and "admin", each holds the name of the active theme (settings theme.site, theme.admin).
// The theme "default" is shipped with the template; it is the fallback when nothing is selected or the choice is broken.
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createStatic } from './static.js';

export const DEFAULT_THEME = 'default';
export const AREAS = ['site', 'admin'];
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CSS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.css$/;

/** Reads and checks one theme.json; returns the theme or throws an Error with the reason. */
function readTheme(root, name) {
  const dir = join(root, name);
  let raw;
  try { raw = JSON.parse(readFileSync(join(dir, 'theme.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { throw new Error('theme.json is missing or is not valid JSON'); }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('theme.json must be an object');
  if (raw.name !== name) throw new Error(`name "${String(raw.name).slice(0, 40)}" does not match the folder "${name}"`);
  if (typeof raw.title !== 'string' || raw.title.trim() === '' || raw.title.length > 60 || /[<>\u0000-\u001f]/.test(raw.title)) throw new Error('title must be 1-60 characters of plain text');
  if (typeof raw.version !== 'string' || !VERSION_RE.test(raw.version)) throw new Error('version must look like 1.0.0');
  const kinds = raw.kind === undefined ? [...AREAS] : Array.isArray(raw.kind) ? raw.kind : [raw.kind];
  if (kinds.length === 0 || !kinds.every((k) => AREAS.includes(k))) throw new Error('kind must be "site", "admin" or a list of them');
  // Stylesheets of each area (files of the theme's public/ folder); the core adds them to {{head}}.
  const styles = { site: ['site.css'], admin: ['admin.css'] };
  if (raw.styles !== undefined) {
    if (raw.styles === null || typeof raw.styles !== 'object' || Array.isArray(raw.styles)) throw new Error('styles must be an object like {"site": ["site.css"]}');
    for (const area of AREAS) {
      const list = raw.styles[area] ?? styles[area];
      if (!Array.isArray(list) || list.length > 10 || !list.every((f) => typeof f === 'string' && CSS_RE.test(f))) throw new Error(`styles.${area} must be a list of up to 10 file names ending in .css`);
      styles[area] = list;
    }
  }
  return { name, styles, title: raw.title.trim(), version: raw.version, kinds: [...new Set(kinds)], dir, viewsDir: join(dir, 'views'), publicDir: join(dir, 'public') };
}

/** Scans the themes folder. Broken themes are reported through log and skipped. */
export function scanThemes(root, log) {
  const themes = new Map();
  let names = [];
  try { names = readdirSync(root); } catch { return themes; }
  for (const name of names.sort()) {
    if (!NAME_RE.test(name) || !existsSync(join(root, name)) || !statSync(join(root, name)).isDirectory()) continue;
    try { themes.set(name, readTheme(root, name)); } catch (err) { log?.warn?.(`Theme "${name}" skipped: ${err.message}`); }
  }
  return themes;
}

export function createThemes({ config, db, log }) {
  const root = config.dirs.themes;
  let themes = scanThemes(root, log);
  const chosen = new Map(); // area -> theme name, filled lazily from the settings table
  const statics = new Map(); // theme name -> static handler

  /** Active theme of an area; falls back to the default theme. */
  async function pick(area) {
    if (!chosen.has(area)) {
      let name = DEFAULT_THEME;
      try { name = (await db.sqlite.get('SELECT value FROM settings WHERE key = ?', [`theme.${area}`]))?.value ?? DEFAULT_THEME; } catch { /* no table yet */ }
      chosen.set(area, name);
    }
    const name = chosen.get(area);
    const theme = themes.get(name);
    if (theme?.kinds.includes(area)) return theme;
    if (name !== DEFAULT_THEME) log?.warn?.(`Theme "${name}" for ${area} is not available: using ${DEFAULT_THEME}`);
    return themes.get(DEFAULT_THEME) ?? null;
  }

  return {
    list: () => [...themes.values()],
    get: (name) => themes.get(name),
    pick,
    /** Folders for the view lookup: the active theme in front, the default theme as the last resort. */
    viewDirs(theme) {
      const base = themes.get(DEFAULT_THEME);
      return { front: theme ? [theme.viewsDir] : [], back: base && base !== theme ? [base.viewsDir] : [] };
    },
    async select(area, name) {
      const theme = themes.get(name);
      if (!AREAS.includes(area)) throw new Error('unknown area');
      if (!theme) throw new Error('unknown theme');
      if (!theme.kinds.includes(area)) throw new Error(`theme "${name}" is not made for ${area}`);
      await db.sqlite.run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [`theme.${area}`, name, Date.now()]);
      chosen.set(area, name);
    },
    rescan() { themes = scanThemes(root, log); statics.clear(); },
    /** Serves /themes/<name>/<file> from themes/<name>/public/. Returns true if a response was sent. */
    async serveAsset(req, res, pathname) {
      const m = /^\/themes\/([a-z][a-z0-9-]{0,31})(\/.+)$/.exec(pathname);
      const theme = m && themes.get(m[1]);
      if (!theme) return false;
      if (!statics.has(theme.name)) statics.set(theme.name, createStatic(theme.publicDir, { cache: config.isProd }));
      return statics.get(theme.name)(req, res, m[2]);
    },
  };
}
