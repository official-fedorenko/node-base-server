// Installing themes from GitHub. A theme is data and templates only: nothing from it is ever executed.
// The repository root is the theme folder (theme.json, views/, public/). The download is never copied wholesale:
// every file is checked and the installed copy is rebuilt from the whitelisted content only (views/*.html,
// public/ static files of known types, a re-written theme.json). Anything else in the repository is ignored.
// Installed themes are recorded in themes.lock (url, tag, commit SHA), like language packs in langs.lock.
import { readFile, writeFile, mkdir, rename, rm, readdir, lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { satisfies, latestTag } from './semver.js';
import { parseSource } from './setup/lock.js';
import { git as realGit } from './setup/git.js';
import { exclusive } from './langs.js';
import { compileTemplate } from './template.js';
import { isViewName } from './views.js';
import { readTheme, scanThemes, DEFAULT_THEME, NAME_RE } from './themes.js';

export const THEME_LOCK_FILE = 'themes.lock';
export const LIMITS = Object.freeze({ totalBytes: 10 * 1024 * 1024, fileBytes: 2 * 1024 * 1024, files: 300, depth: 6 });
const PUBLIC_EXT = new Set(['.css', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.txt']);
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // no leading dot
const WIN_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
const SHA_RE = /^[0-9a-f]{40}$/;
// theme.json keys that are kept in the installed copy (the rest is dropped).
const META_KEYS = ['name', 'title', 'version', 'kind', 'core', 'styles', 'modes', 'pages'];

export class ThemeInstallError extends Error {
  constructor(message) { super(message); this.name = 'ThemeInstallError'; }
}
const fail = (message) => { throw new ThemeInstallError(message); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// --- walking and checking the downloaded tree ------------------------------------------------------

/** Checks one path segment; rel is the path inside the repository (for messages). */
function checkSegment(seg, rel) {
  if (!SEGMENT_RE.test(seg) || seg.endsWith('.') || WIN_RESERVED.test(seg.split('.')[0])) fail(`${rel}: the file name is not allowed (Latin letters, digits, dot, hyphen and underscore; no leading dot, no reserved names)`);
}

/**
 * Walks views/ and public/ of the repository and returns [{ rel, abs, size, kind }] (kind: "views" or "public").
 * Only regular files are accepted; the limits are checked here, before anything is read.
 */
async function collect(repo) {
  const out = [];
  const seen = new Set();
  let total = 0;
  async function walk(abs, rel, depth) {
    for (const name of (await readdir(abs)).sort()) {
      const childRel = `${rel}/${name}`;
      const childAbs = join(abs, name);
      if (name === '.gitkeep') continue; // a placeholder for an empty folder: harmless, and not copied into the installed theme
      checkSegment(name, childRel);
      const st = await lstat(childAbs);
      if (st.isSymbolicLink()) fail(`${childRel}: symbolic links are not allowed`);
      if (st.isDirectory()) {
        if (depth + 1 >= LIMITS.depth) fail(`${childRel}: the folder is nested deeper than ${LIMITS.depth} levels`);
        await walk(childAbs, childRel, depth + 1);
        continue;
      }
      if (!st.isFile()) fail(`${childRel}: only regular files are allowed`);
      if (st.nlink > 1) fail(`${childRel}: hard links are not allowed`);
      if (depth + 1 > LIMITS.depth) fail(`${childRel}: the path is deeper than ${LIMITS.depth} levels`);
      const lower = childRel.toLowerCase();
      if (seen.has(lower)) fail(`${childRel}: another file differs from it only by letter case`);
      seen.add(lower);
      const ext = extname(name).toLowerCase();
      const kind = childRel.startsWith('views/') ? 'views' : 'public';
      if (kind === 'views' ? ext !== '.html' : !PUBLIC_EXT.has(ext)) fail(`${childRel}: the file type "${ext || '(none)'}" is not allowed in ${kind}/${kind === 'views' ? ' (only .html)' : ''}`);
      if (st.size > LIMITS.fileBytes) fail(`${childRel}: the file is larger than 2 MB`);
      if (out.length + 1 > LIMITS.files) fail(`the theme has more than ${LIMITS.files} files`);
      total += st.size;
      if (total > LIMITS.totalBytes) fail('the theme is larger than 10 MB');
      out.push({ rel: childRel, abs: childAbs, size: st.size, kind });
    }
  }
  for (const dir of ['views', 'public']) {
    const abs = join(repo, dir);
    let st;
    try { st = await lstat(abs); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (st.isSymbolicLink() || !st.isDirectory()) fail(`${dir}: must be a folder`);
    await walk(abs, dir, 1);
  }
  return out;
}

const decode = (buf, rel) => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return fail(`${rel}: the file is not valid UTF-8 text`); }
};

/** CSS: no external imports, no legacy script hooks. Comments are removed first so that they cannot hide anything. */
function checkCss(text, rel) {
  const css = text.replace(/\/\*[^]*?\*\//g, ' ');
  if (/@import\s*(?:url\(\s*)?['"]?\s*(?:https?:)?\/\//i.test(css)) fail(`${rel}: @import of an external address is not allowed`);
  if (/expression\s*\(/i.test(css)) fail(`${rel}: "expression(" is not allowed`);
  if (/javascript\s*:/i.test(css)) fail(`${rel}: "javascript:" is not allowed`);
}

/** SVG: rejected (not cleaned) if it can run code. */
function checkSvg(text, rel) {
  if (/<\s*(?:[\w.-]+\s*:\s*)?script/i.test(text)) fail(`${rel}: <script> is not allowed in SVG`);
  if (/[\s"'/]on[a-z]+\s*=/i.test(text)) fail(`${rel}: event attributes (on...=) are not allowed in SVG`);
  if (/foreignObject/i.test(text)) fail(`${rel}: foreignObject is not allowed in SVG`);
  if (/javascript\s*:/i.test(text)) fail(`${rel}: "javascript:" is not allowed in SVG`);
  // Entities could spell "javascript:" or a tag name in a way the checks above do not see.
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(text)) fail(`${rel}: DOCTYPE and ENTITY declarations are not allowed in SVG`);
  if (/&#/.test(text)) fail(`${rel}: numeric character references are not allowed in SVG`);
  // A link may only point inside the file.
  for (const m of text.matchAll(/\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    if (!(m[1] ?? m[2]).trim().startsWith('#')) fail(`${rel}: SVG links may only point to "#id"`);
  }
}

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'data', 'cite', 'background', 'ping', 'xlink:href', 'manifest']);
const BANNED_TAGS = new Set(['link', 'script', 'set', 'animate', 'animatetransform', 'animatemotion', 'use', 'embed', 'object', 'iframe', 'base', 'applet', 'frame', 'frameset']);

/**
 * A theme from GitHub is "never code". The template is scanned tag by tag (quoted values are respected, so a ">" or a
 * missing space cannot hide an attribute): no script-like or loading tags, no on* attributes, no meta refresh,
 * no literal link with a scheme other than http, https or mailto (entities and control characters are looked through),
 * and no raw {{{ }}} output. Substitutions in links are checked by the template engine itself.
 */
function checkThemeHtml(text, rel) {
  if (text.includes('{{{')) fail(`${rel}: raw output {{{ }}} is not allowed in templates of an installed theme`);
  const tagRe = /<\s*\/?\s*([A-Za-z][^\s\/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)>?/g;
  for (const m of text.matchAll(tagRe)) {
    const tag = m[1].toLowerCase().replace(/^[\w.-]+:/, ''); // <s:script> is a script too
    if (BANNED_TAGS.has(tag)) fail(`${rel}: <${tag}> is not allowed in templates of an installed theme`);
    const attrRe = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    for (const a of m[2].matchAll(attrRe)) {
      const name = a[1].toLowerCase();
      const value = a[2] ?? a[3] ?? a[4] ?? '';
      if (name.startsWith('on')) fail(`${rel}: event attributes (${name}=) are not allowed in templates of an installed theme`);
      if (tag === 'meta' && name === 'http-equiv') fail(`${rel}: <meta http-equiv> is not allowed in templates of an installed theme`);
      if (name === 'srcset' || name === 'imagesrcset') fail(`${rel}: ${name} is not allowed in templates of an installed theme`);
      if (name === 'style' && /javascript\s*:|expression\s*\(|@import|url\(\s*['"]?\s*(?:https?:)?\/\//i.test(value)) fail(`${rel}: this style attribute is not allowed in templates of an installed theme`);
      if (name === 'srcdoc') fail(`${rel}: srcdoc is not allowed in templates of an installed theme`);
      if (URL_ATTRS.has(name) || name === 'xlink:href') {
        const literal = value.replace(/\{\{[^}]*\}\}/g, '');
        if (/&(?:#|colon;|tab;|newline;)/i.test(literal)) fail(`${rel}: character references are not allowed in links of an installed theme`);
        const cleaned = literal.replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, '');
        const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(cleaned);
        if (scheme && !['http', 'https', 'mailto'].includes(scheme[1].toLowerCase())) fail(`${rel}: links with the scheme "${scheme[1]}:" are not allowed in templates of an installed theme`);
        if (/^[\\/]{2}/.test(cleaned)) fail(`${rel}: protocol-relative links are not allowed in templates of an installed theme`);
      }
    }
  }
}

/**
 * Template check: every view must compile. Partials are looked up in the new theme, then in the default theme;
 * a partial that is in neither (it may belong to a module) is not an error here.
 */
async function checkTemplate(source, rel, partials) {
  const text = source.replace(/\{\{![^]*?\}\}/g, ''); // comments vanish in the page: the checks must see what the browser sees
  checkThemeHtml(text, rel);
  const resolvePartial = async (name) => {
    if (!isViewName(name)) throw new Error('invalid partial name');
    for (const [id, dir] of partials) {
      const file = join(dir, `${name}.html`);
      if (existsSync(file)) return { id: `${id}:${name}`, source: await readFile(file, 'utf8') };
    }
    return { id: `missing:${name}`, source: '' };
  };
  try { await compileTemplate(source, { name: rel, resolvePartial, strict: true }); } catch (err) { fail(`${rel}: the template does not compile: ${String(err.message).split('\n')[0].slice(0, 200)}`); }
}

/** Reads theme.json from the repository root; returns the parsed object (limits: regular file, up to 256 KB). */
async function readMeta(repo) {
  const file = join(repo, 'theme.json');
  let st;
  try { st = await lstat(file); } catch (e) { return fail(e.code === 'ENOENT' ? 'the repository has no theme.json at its root' : `theme.json: ${e.message}`); }
  if (!st.isFile()) fail('theme.json must be a regular file');
  if (st.size > 256 * 1024) fail('theme.json is larger than 256 KB');
  let raw;
  try { raw = JSON.parse(decode(await readFile(file), 'theme.json').replace(/^﻿/, '')); } catch (e) { return fail(e instanceof ThemeInstallError ? e.message : `theme.json: invalid JSON (${e.message})`); }
  if (!isObject(raw)) fail('theme.json must be an object');
  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) fail('theme.json: "name" must be 1-32 characters: lower-case Latin letters, digits and hyphens, starting with a letter');
  if (raw.name === DEFAULT_THEME) fail(`theme.json: the name "${DEFAULT_THEME}" is reserved for the stock theme`);
  return raw;
}

/**
 * Validates the repository in repoDir and writes the clean copy to <stageRoot>/<name>/.
 * Returns the theme (as core/themes.js reads it). Throws ThemeInstallError with a one-line reason.
 */
async function buildTheme(config, repoDir, stageRoot, { coreVersion, expectName } = {}) {
  const raw = await readMeta(repoDir);
  if (expectName !== undefined && raw.name !== expectName) fail(`theme.json: the theme is "${raw.name}", not "${expectName}"`);
  const name = raw.name;
  const files = await collect(repoDir);
  const stage = join(stageRoot, name);
  await mkdir(stage);
  await writeFile(join(stage, 'theme.json'), JSON.stringify(Object.fromEntries(META_KEYS.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]])), null, 2) + '\n', 'utf8');
  let theme;
  try { theme = readTheme(stageRoot, name); } catch (err) { return fail(`theme.json: ${err.message}`); }
  if (theme.core !== null) {
    let ok = true;
    try { if (coreVersion !== undefined) ok = satisfies(coreVersion, theme.core); } catch { fail('theme.json: "core" is not a valid version range'); }
    if (!ok) fail(`the theme needs core ${theme.core}, this is ${coreVersion}`);
  }
  // Partials for the template check: the new theme (the staged copy, filled below) and the stock one.
  const partials = [['new', join(stage, 'views', 'partials')], ['default', join(config.dirs.themes, DEFAULT_THEME, 'views', 'partials')]];
  const templates = [];
  for (const f of files) {
    const buf = await readFile(f.abs);
    if (buf.length > LIMITS.fileBytes) fail(`${f.rel}: the file is larger than 2 MB`);
    const ext = extname(f.rel).toLowerCase();
    if (f.kind === 'views') {
      templates.push([f.rel, decode(buf, f.rel)]);
    } else if (ext === '.css') {
      checkCss(decode(buf, f.rel), f.rel);
    } else if (ext === '.svg') {
      checkSvg(decode(buf, f.rel), f.rel);
    } else if (ext === '.txt') {
      decode(buf, f.rel);
    }
    const target = join(stage, ...f.rel.split('/'));
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, buf);
  }
  for (const [rel, text] of templates) await checkTemplate(text, rel, partials);
  return theme;
}

// --- lock (themes.lock) ----------------------------------------------------------------------------

export async function readThemeLock(root) {
  let text;
  try { text = await readFile(join(root, THEME_LOCK_FILE), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { themes: {} }; throw e; }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new ThemeInstallError(`${THEME_LOCK_FILE}: invalid JSON (${e.message})`); }
  if (!isObject(data) || !isObject(data.themes)) throw new ThemeInstallError(`${THEME_LOCK_FILE}: an object { "themes": { ... } } was expected`);
  const themes = {};
  for (const [name, e] of Object.entries(data.themes)) {
    if (!NAME_RE.test(name) || name === DEFAULT_THEME || !isObject(e) || e.type !== 'github' || typeof e.url !== 'string' || !SHA_RE.test(e.sha ?? '')) throw new ThemeInstallError(`${THEME_LOCK_FILE}: invalid entry "${String(name).slice(0, 40)}"`);
    let source;
    try { source = parseSource(e.tag == null ? e.url : `${e.url}@${e.tag}`); } catch { throw new ThemeInstallError(`${THEME_LOCK_FILE}: invalid address or tag for "${name}"`); }
    themes[name] = { type: 'github', url: source.url, tag: source.tag, sha: e.sha };
  }
  return { themes };
}

async function writeThemeLock(root, lock) {
  const themes = Object.fromEntries(Object.keys(lock.themes).sort().map((n) => [n, lock.themes[n]]));
  const file = join(root, THEME_LOCK_FILE);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    await writeFile(tmp, JSON.stringify({ themes }, null, 2) + '\n', 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

async function remember(config, name, entry) {
  const lock = await readThemeLock(config.root);
  if (entry) lock.themes[name] = entry; else delete lock.themes[name];
  await writeThemeLock(config.root, lock);
}

// --- install, restore, remove ----------------------------------------------------------------------

/** Removes leftovers of crashed installs (.dl-*, .old-* older than an hour). */
async function sweep(dir) {
  let names;
  try { names = await readdir(dir); } catch { return; }
  for (const n of names) {
    if (!/^\.(?:dl|old)-/.test(n)) continue;
    try { if (Date.now() - (await lstat(join(dir, n))).mtimeMs > 3_600_000) await rm(join(dir, n), { recursive: true, force: true }); } catch { /* busy: next time */ }
  }
}

/** Moves stageRoot/<name> to themes/<name>; an existing theme is replaced, and put back if the move fails. */
async function swapIn(dir, stageRoot, name) {
  const target = join(dir, name);
  const old = join(dir, `.old-${randomBytes(6).toString('hex')}`);
  let moved = false;
  if (existsSync(target)) { await rename(target, old); moved = true; }
  try {
    await rename(join(stageRoot, name), target);
  } catch (err) {
    if (moved) await rename(old, target);
    throw err;
  }
  if (moved) await rm(old, { recursive: true, force: true, maxRetries: 3 });
}

/** A temporary folder next to the themes (a dot-prefixed name is skipped by the theme scanner). */
async function workDir(config) {
  const dir = config.dirs.themes;
  await mkdir(dir, { recursive: true });
  await sweep(dir);
  const tmp = join(dir, `.dl-${randomBytes(6).toString('hex')}`);
  await mkdir(tmp);
  return tmp;
}

/**
 * Installs a theme from https://github.com/<owner>/<repository>[@tag] (theme.json at the repository root).
 * An existing theme of the same name (not "default") is replaced; if anything fails it stays as it was.
 * opts: { coreVersion, deps: { git }, lock = true }. Returns { name, title, version, source }.
 */
export const installFromGithub = (config, text, opts) => exclusive(() => installFromGithubNow(config, text, opts));
async function installFromGithubNow(config, text, { coreVersion, deps = {}, lock = true } = {}) {
  const git = deps.git ?? realGit;
  const { url, tag: wanted } = parseSource(text);
  let tag = wanted;
  if (!tag) tag = latestTag((await git.lsRemoteTags(url)).map((t) => t.name)) ?? null; // no tags: the main branch
  const tmp = await workDir(config);
  try {
    const sha = await git.clone(url, tag, join(tmp, 'repo'));
    const stageRoot = join(tmp, 'stage');
    await mkdir(stageRoot);
    const theme = await buildTheme(config, join(tmp, 'repo'), stageRoot, { coreVersion });
    // Only a theme installed earlier from GitHub may be replaced: a hand-made folder of the same name is not ours to delete.
    if (existsSync(join(config.dirs.themes, theme.name)) && !(await readThemeLock(config.root)).themes?.[theme.name]) {
      fail(`themes/${theme.name} exists and was not installed from GitHub: remove or rename it first`);
    }
    await swapIn(config.dirs.themes, stageRoot, theme.name);
    const source = { type: 'github', url, tag, sha };
    if (lock) await remember(config, theme.name, source);
    return { name: theme.name, title: theme.title, version: theme.version, source };
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Reinstalls the themes of themes.lock that are missing from themes/ (a clean clone), at the locked commits. Returns the names. */
export const restoreFromLock = (config, opts) => exclusive(() => restoreFromLockNow(config, opts));
async function restoreFromLockNow(config, { coreVersion, deps = {} } = {}) {
  const git = deps.git ?? realGit;
  const { themes } = await readThemeLock(config.root);
  const done = [];
  for (const [name, e] of Object.entries(themes)) {
    if (existsSync(join(config.dirs.themes, name, 'theme.json'))) continue;
    const tmp = await workDir(config);
    try {
      await git.fetchSha(e.url, e.sha, join(tmp, 'repo'));
      const stageRoot = join(tmp, 'stage');
      await mkdir(stageRoot);
      await buildTheme(config, join(tmp, 'repo'), stageRoot, { coreVersion, expectName: name });
      await swapIn(config.dirs.themes, stageRoot, name);
      done.push(name);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return done;
}

/**
 * Removes a theme installed from GitHub. Refused for "default", for a theme that is in use (opts.inUse: names)
 * and for a folder that was not installed by us (no themes.lock entry): delete those by hand.
 */
export const removeTheme = (config, name, opts) => exclusive(() => removeThemeNow(config, name, opts));
async function removeThemeNow(config, name, { inUse = [] } = {}) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) fail('invalid theme name');
  if (name === DEFAULT_THEME) fail(`the theme "${DEFAULT_THEME}" is part of the template and cannot be removed`);
  const dir = join(config.dirs.themes, name);
  if (!existsSync(dir)) fail(`the theme "${name}" is not installed`);
  if (inUse.includes(name)) fail(`the theme "${name}" is selected; select another theme first`);
  const lock = await readThemeLock(config.root);
  if (!lock.themes[name]) fail(`the theme "${name}" was not installed from GitHub (not in ${THEME_LOCK_FILE}); delete its folder by hand`);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  await remember(config, name, null);
}

/** All themes on disk: [{ name, title, version, source }]; source is { type: 'bundled' | 'local' | 'github', url?, tag?, sha? }. */
export async function listInstalled(config, log) {
  const lock = await readThemeLock(config.root).catch(() => ({ themes: {} }));
  return [...scanThemes(config.dirs.themes, log).values()].map((t) => ({
    name: t.name, title: t.title, version: t.version,
    source: t.name === DEFAULT_THEME ? { type: 'bundled' } : (lock.themes[t.name] ?? { type: 'local' }),
  }));
}
