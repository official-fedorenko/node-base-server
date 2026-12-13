// Template loader: the project's views/, then module views/; pages, layouts (layouts/) and partials (partials/).
// In production compiled templates are cached; otherwise they are read from disk on every request.
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { compileTemplate, TemplateError } from './template.js';

const WIN_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;

/** True if the string is a valid view name (the rules used by the loader). */
export const isViewName = (name) => typeof name === 'string' && NAME_RE.test(name) && !name.split('/').some((p) => WIN_RESERVED.test(p));

/**
 * dirs: array of views folders (project first, then modules); may be changed after creation.
 * Returns { render(view, ctx, env) -> Promise<string>, clear() }.
 * env: { t, head } for the template; the layout receives content (the page result) and head.
 */
export function createViews({ dirs, cache = false }) {
  const compiled = new Map();

  async function find(kind, name, extra = {}) {
    if (typeof name !== 'string' || !NAME_RE.test(name) || name.split('/').some((p) => WIN_RESERVED.test(p))) throw new Error(`invalid template name "${String(name).slice(0, 40)}"`);
    const rel = kind ? join(kind, ...name.split('/')) + '.html' : join(...name.split('/')) + '.html';
    for (const dir of [...(extra.front ?? []), ...dirs, ...(extra.back ?? [])]) {
      const file = join(dir, rel);
      let real;
      try { real = await realpath(file); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue; throw e; }
      const base = await realpath(dir);
      if (!real.startsWith(base + sep)) continue; // link pointing outside the views folder
      return { id: real, source: await readFile(real, 'utf8') };
    }
    throw new Error(`template ${kind ? `${kind}/` : ''}${name} not found`);
  }

  async function load(kind, name, extra = {}) {
    const key = `${kind}:${name}:${(extra.front ?? []).join('|')}:${(extra.back ?? []).join('|')}`;
    if (cache && compiled.has(key)) return compiled.get(key);
    const promise = (async () => {
      const { id, source } = await find(kind, name, extra);
      return compileTemplate(source, {
        name: `${kind ? `${kind}/` : ''}${name}`,
        id,
        resolvePartial: (partial) => find('partials', partial, extra),
      });
    })();
    if (cache) {
      compiled.set(key, promise);
      promise.catch(() => compiled.delete(key)); // do not cache errors
    }
    return promise;
  }

  return {
    dirs,
    /** extra: { front, back } folders searched before and after dirs (a theme and the default theme). */
    async render(view, ctx = {}, env = {}, extra = {}) {
      const page = await load('', view, extra);
      const content = page.render(ctx, env);
      if (!page.layout) return content;
      const layout = await load('layouts', page.layout, extra);
      return layout.render(ctx, { ...env, content });
    },
    clear() { compiled.clear(); },
  };
}

export { TemplateError };
