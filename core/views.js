// Загрузчик шаблонов: views/ проекта, затем views/ модулей; страницы, каркасы (layouts/) и частичные (partials/).
// В production скомпилированные шаблоны кэшируются, иначе читаются с диска при каждом запросе.
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { compileTemplate, TemplateError } from './template.js';

const WIN_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;

/**
 * dirs: массив папок views (проект первым, затем модули); может изменяться после создания.
 * Возвращает { render(view, ctx, env) -> Promise<string>, clear() }.
 * env: { t, head } для шаблона; каркас получает content (результат страницы) и head.
 */
export function createViews({ dirs, cache = false }) {
  const compiled = new Map();

  async function find(kind, name) {
    if (typeof name !== 'string' || !NAME_RE.test(name) || name.split('/').some((p) => WIN_RESERVED.test(p))) throw new Error(`недопустимое имя шаблона «${String(name).slice(0, 40)}»`);
    const rel = kind ? join(kind, ...name.split('/')) + '.html' : join(...name.split('/')) + '.html';
    for (const dir of dirs) {
      const file = join(dir, rel);
      let real;
      try { real = await realpath(file); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue; throw e; }
      const base = await realpath(dir);
      if (!real.startsWith(base + sep)) continue; // ссылка наружу из папки views
      return { id: real, source: await readFile(real, 'utf8') };
    }
    throw new Error(`шаблон ${kind ? `${kind}/` : ''}${name} не найден`);
  }

  async function load(kind, name) {
    const key = `${kind}:${name}`;
    if (cache && compiled.has(key)) return compiled.get(key);
    const promise = (async () => {
      const { id, source } = await find(kind, name);
      return compileTemplate(source, {
        name: `${kind ? `${kind}/` : ''}${name}`,
        id,
        resolvePartial: (partial) => find('partials', partial),
      });
    })();
    if (cache) {
      compiled.set(key, promise);
      promise.catch(() => compiled.delete(key)); // ошибки не кэшируем
    }
    return promise;
  }

  return {
    dirs,
    async render(view, ctx = {}, env = {}) {
      const page = await load('', view);
      const content = page.render(ctx, env);
      if (!page.layout) return content;
      const layout = await load('layouts', page.layout);
      return layout.render(ctx, { ...env, content });
    },
    clear() { compiled.clear(); },
  };
}

export { TemplateError };
