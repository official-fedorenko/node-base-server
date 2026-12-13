// Themes: the look of the site and of the admin. A theme is a folder themes/<name>/ with theme.json, views/ (layouts,
// partials, pages; any module view can be overridden by a file with the same name) and public/ (css, images, served at
// /themes/<name>/...). A theme is data and templates only: no server code is ever executed.
// Two slots, "site" and "admin", each holds the name of the active theme (settings theme.site, theme.admin).
// The theme "default" is shipped with the template; it is the fallback when nothing is selected or the choice is broken.
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createStatic } from './static.js';
import { isViewName } from './views.js';
import { validateRange } from './semver.js';

export const DEFAULT_THEME = 'default';
export const AREAS = ['site', 'admin'];
export const MODES = ['light', 'dark']; // the colour modes a theme may offer; the visitor's choice is the cookie "mode" (light, dark or auto)
export const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CSS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.css$/;

const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const FIELD_TYPES = new Set(['text', 'textarea', 'html', 'url']);
const LANG_KEY_RE = /^[a-z]{2,3}$/;
export const MAX_TEMPLATE_FIELDS = 50;

/** A {lang: text} map (labels, titles): plain text, at most 100 characters each. */
function readTexts(value, what) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new Error(`${what} must be an object like {"en": "Text"}`);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!LANG_KEY_RE.test(k) || typeof v !== 'string' || !v.trim() || v.length > 100 || /[<>\u0000-\u001f]/.test(v)) throw new Error(`${what}: bad entry "${k.slice(0, 10)}"`);
    out[k] = v.trim();
  }
  return Object.freeze(out);
}

/** The optional "pages" section: page templates for the pages module (view name and editable fields). */
function readPages(raw) {
  if (raw === undefined) return null;
  const tpls = raw?.templates;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || tpls === null || typeof tpls !== 'object' || Array.isArray(tpls)) throw new Error('pages must be an object like {"templates": {...}}');
  const templates = {};
  for (const [key, t] of Object.entries(tpls)) {
    if (!NAME_RE.test(key)) throw new Error(`pages.templates: bad key "${key.slice(0, 40)}"`);
    if (t === null || typeof t !== 'object' || Array.isArray(t)) throw new Error(`pages.templates.${key} must be an object`);
    if (!isViewName(t.view)) throw new Error(`pages.templates.${key}.view is not a valid view name`);
    const fields = t.fields ?? [];
    if (!Array.isArray(fields) || fields.length > MAX_TEMPLATE_FIELDS) throw new Error(`pages.templates.${key}.fields: a list of up to ${MAX_TEMPLATE_FIELDS} fields`);
    const seen = new Set();
    const list = fields.map((f) => {
      if (f === null || typeof f !== 'object' || !FIELD_NAME_RE.test(f.name) || seen.has(f.name)) throw new Error(`pages.templates.${key}: bad or repeated field name`);
      if (!FIELD_TYPES.has(f.type)) throw new Error(`pages.templates.${key}.${f.name}: type must be text, textarea, html or url`);
      seen.add(f.name);
      return Object.freeze({ name: f.name, type: f.type, label: f.label === undefined ? Object.freeze({}) : readTexts(f.label, `pages.templates.${key}.${f.name}.label`) });
    });
    templates[key] = Object.freeze({ key, view: t.view, title: readTexts(t.title, `pages.templates.${key}.title`), fields: Object.freeze(list) });
  }
  return Object.freeze({ templates: Object.freeze(templates) });
}

/** Reads and checks one theme.json; returns the theme or throws an Error with the reason. */
export function readTheme(root, name) {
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
  // Colour modes the theme's stylesheets implement. With both, the core offers a switcher (cookie "mode"); otherwise there is none.
  let modes = [];
  if (raw.modes !== undefined) {
    if (!Array.isArray(raw.modes) || raw.modes.length > 2 || !raw.modes.every((m) => MODES.includes(m)) || new Set(raw.modes).size !== raw.modes.length) throw new Error('modes must be a list of "light" and "dark"');
    modes = raw.modes;
  }
  // Optional range of core versions the theme was made for (checked when it is installed from GitHub).
  let core = null;
  if (raw.core !== undefined) {
    if (typeof raw.core !== 'string' || raw.core.length > 64) throw new Error('core must be a version range string');
    try { validateRange(raw.core); } catch { throw new Error('core is not a valid version range'); }
    core = raw.core;
  }
  return { name, core, styles, modes, pages: readPages(raw.pages), title: raw.title.trim(), version: raw.version, kinds: [...new Set(kinds)], dir, viewsDir: join(dir, 'views'), publicDir: join(dir, 'public') };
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
  // A declared page template whose view file is nowhere (neither in the theme nor in the default theme) renders as
  // a 404 for that page: the theme still loads, but say so in the log.
  const base = themes.get(DEFAULT_THEME);
  for (const theme of themes.values()) {
    for (const tpl of Object.values(theme.pages?.templates ?? {})) {
      const file = `${tpl.view}.html`;
      if (!existsSync(join(theme.viewsDir, file)) && !(base && existsSync(join(base.viewsDir, file)))) {
        log?.warn?.(`Theme "${theme.name}": page template "${tpl.key}" uses the view "${tpl.view}", which does not exist`);
      }
    }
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
    /**
     * Page templates for the pages module: those of the given theme first, then those of the default theme
     * for the keys the theme does not define (a theme without a "pages" section inherits them all).
     * Item: { key, title: {lang: text}, view, fields: [{name, type, label}] }.
     */
    pageTemplates(theme) {
      const out = new Map();
      for (const t of [theme, themes.get(DEFAULT_THEME)]) {
        for (const [key, tpl] of Object.entries(t?.pages?.templates ?? {})) if (!out.has(key)) out.set(key, tpl);
      }
      return [...out.values()];
    },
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
