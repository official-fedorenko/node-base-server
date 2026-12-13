// Admin: themes. One theme for the site and one for the admin (see core/themes.js); the choice applies at once.
// Themes (templates and styles, no code) can also be installed from a public GitHub repository and removed here
// (core/themes-install.js). Installing and removing take effect at once as well: the theme list is rescanned.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installFromGithub, removeTheme, listInstalled, ThemeInstallError } from '../../core/themes-install.js';

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function registerThemes(app, { render, back, opts }) {
  const { router, themes, config, log } = app;
  const AREAS = ['site', 'admin'];
  const coreVersion = JSON.parse(readFileSync(join(config.root, 'package.json'), 'utf8')).version;
  let busy = false; // one installation at a time: a download can take a while
  const reasons = new Map(); // admin id -> the reason of the last failure, shown once

  const sourceText = (s) => (s.type === 'github' ? `${s.url.replace('https://github.com/', '')}${s.tag ? `@${s.tag}` : ''}` : s.type);

  router.get('/admin/themes', async (req, res) => {
    const areas = [];
    const active = new Set();
    for (const area of AREAS) {
      const current = await themes.pick(area);
      if (current) active.add(current.name);
      areas.push({
        area,
        label: app.t(req.lang, `admin.themes.${area}`),
        options: themes.list().filter((t) => t.kinds.includes(area)).map((t) => ({ area, name: t.name, title: t.title, version: t.version, current: t.name === current?.name })),
      });
    }
    const installed = (await listInstalled(config, log)).map((t) => ({
      name: t.name, title: t.title, version: t.version,
      source: t.source.type === 'bundled' ? app.t(req.lang, 'admin.themes.shipped') : t.source.type === 'local' ? app.t(req.lang, 'admin.themes.local') : sourceText(t.source),
      canRemove: t.source.type === 'github' && !active.has(t.name),
      inUse: active.has(t.name),
    }));
    const reason = reasons.get(req.user.id) ?? '';
    reasons.delete(req.user.id);
    return render(req, res, 'admin/themes', { areas, installed, toasts: reason ? [{ type: 'error', text: reason }] : [] });
  }, opts);

  router.post('/admin/themes/use', async (req, res) => {
    const area = typeof req.body?.area === 'string' ? req.body.area : '';
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    try {
      await themes.select(area, name);
    } catch {
      return back(res, '/admin/themes', 'theme_bad');
    }
    await app.audit({ userId: req.user.id, action: 'admin.theme.use', target: `${area}:${name}`, req });
    return back(res, '/admin/themes', 'theme_set');
  }, opts);

  router.post('/admin/themes/install', async (req, res) => {
    const source = typeof req.body?.source === 'string' ? req.body.source.trim() : '';
    if (!source.startsWith('https://github.com/') || source.length > 200) return back(res, '/admin/themes', 'theme_bad_source');
    if (busy) return back(res, '/admin/themes', 'theme_busy');
    busy = true;
    try {
      const result = await installFromGithub(config, source, { coreVersion, deps: app.themeInstallDeps ?? {} }); // deps: replaced in tests
      themes.rescan();
      await app.audit({ userId: req.user.id, action: 'themes.install', target: result.name, details: { version: result.version, source: source.slice(0, 200), sha: result.source.sha }, req });
      return back(res, '/admin/themes', 'theme_installed');
    } catch (err) {
      log.warn(`Theme installation failed: ${err.message}`);
      // Only the reasons that are about the theme itself are shown; anything else (network, git) is generic.
      reasons.set(req.user.id, err instanceof ThemeInstallError || /Module address|Tag:/.test(err.message) ? err.message : 'The theme could not be downloaded (see the server log).');
      return back(res, '/admin/themes', 'theme_failed');
    } finally {
      busy = false;
    }
  }, opts);

  router.post('/admin/themes/:name/remove', async (req, res) => {
    const name = req.params.name;
    if (!NAME_RE.test(name)) return back(res, '/admin/themes', 'theme_bad_source');
    try {
      const inUse = [];
      for (const area of AREAS) inUse.push((await themes.pick(area))?.name);
      await removeTheme(config, name, { inUse });
      themes.rescan();
    } catch (err) {
      if (!(err instanceof ThemeInstallError)) throw err;
      reasons.set(req.user.id, err.message);
      return back(res, '/admin/themes', 'theme_failed');
    }
    await app.audit({ userId: req.user.id, action: 'themes.remove', target: name, req });
    return back(res, '/admin/themes', 'theme_removed');
  }, opts);
}
