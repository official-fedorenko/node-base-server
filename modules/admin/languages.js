// Admin: interface languages. Language packs (data only, see core/langs.js) are installed from the packs shipped
// with the template or from a public GitHub repository, and removed here. They apply after a restart.
// Also here: the language switcher of the admin pages (a cookie), since these pages have no language prefix.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installBundled, installFromGithub, removePack, listInstalled, listBundled, LangPackError } from '../../core/langs.js';
import { safeNext } from '../auth/lib.js';
import { cookieIsSecure } from '../../core/request.js';

const CODE_RE = /^[a-z]{2,3}$/;

export function registerLanguages(app, { render, back, opts }) {
  const { router, config, log } = app;
  const coreVersion = JSON.parse(readFileSync(join(config.root, 'package.json'), 'utf8')).version;
  let busy = false; // one installation at a time: a download can take a while
  const flash = new Map(); // admin id -> the reason of the last failure, shown once

  router.get('/admin/languages', async (req, res) => {
    const installed = await listInstalled(config);
    const byCode = new Map(installed.map((p) => [p.code, p]));
    const languages = config.langs.map((code) => {
      const pack = byCode.get(code);
      return {
        code,
        title: code === 'en' ? 'English' : (pack?.title ?? code),
        version: pack?.version ?? '',
        source: !pack ? '' : pack.source?.type === 'github' ? `${pack.source.url.replace('https://github.com/', '')}${pack.source.tag ? `@${pack.source.tag}` : ''}` : pack.source?.type === 'bundled' ? 'bundled' : '',
        builtIn: code === 'en',
        noDictionary: code !== 'en' && !pack,
        isDefault: code === config.defaultLang,
        canRemove: Boolean(pack),
      };
    });
    const pending = installed.filter((p) => !config.langs.includes(p.code)).map((p) => ({ code: p.code, title: p.title }));
    const bundled = (await listBundled(config)).filter((b) => !byCode.has(b.code)).map((b) => ({ code: b.code, title: b.title, version: b.version }));
    const reason = flash.get(req.user.id) ?? '';
    flash.delete(req.user.id);
    return render(req, res, 'admin/languages', { languages, pending, hasPending: pending.length > 0, bundled, hasBundled: bundled.length > 0, toasts: reason ? [{ type: 'error', text: reason }] : [] });
  }, opts);

  router.post('/admin/languages/install', async (req, res) => {
    const source = typeof req.body?.source === 'string' ? req.body.source.trim() : '';
    if (!source || source.length > 200) return back(res, '/admin/languages', 'lang_bad_source');
    if (busy) return back(res, '/admin/languages', 'lang_busy');
    busy = true;
    try {
      let meta;
      if (source.startsWith('bundled:')) {
        const code = source.slice('bundled:'.length);
        if (!CODE_RE.test(code)) return back(res, '/admin/languages', 'lang_bad_source');
        meta = await installBundled(config, code, { coreVersion });
      } else if (source.startsWith('https://github.com/')) {
        meta = await installFromGithub(config, source, { coreVersion });
      } else {
        return back(res, '/admin/languages', 'lang_bad_source');
      }
      await app.audit({ userId: req.user.id, action: 'admin.lang.install', target: meta.code, details: { version: meta.version, source: source.slice(0, 200) }, req });
      return back(res, '/admin/languages', 'lang_installed');
    } catch (err) {
      log.warn(`Language pack installation failed: ${err.message}`);
      // Only the reasons that are about the pack itself are shown; anything else (network, git) is generic.
      flash.set(req.user.id, err instanceof LangPackError || /Module address|Tag:/.test(err.message) ? err.message : 'The pack could not be downloaded (see the server log).');
      return back(res, '/admin/languages', 'lang_failed');
    } finally {
      busy = false;
    }
  }, opts);

  router.post('/admin/languages/:code/remove', async (req, res) => {
    const code = req.params.code;
    if (!CODE_RE.test(code)) return back(res, '/admin/languages', 'lang_bad_source');
    try {
      await removePack(config, code);
    } catch (err) {
      if (!(err instanceof LangPackError)) throw err;
      flash.set(req.user.id, err.message);
      return back(res, '/admin/languages', 'lang_failed');
    }
    await app.audit({ userId: req.user.id, action: 'admin.lang.remove', target: code, req });
    return back(res, '/admin/languages', 'lang_removed');
  }, opts);

  // The switcher: a POST (it changes state: a cookie) from any admin page; goes back to the page it came from.
  router.post('/admin/lang', (req, res) => {
    const code = req.body?.lang;
    if (typeof code === 'string' && config.langs.includes(code)) {
      res.setHeader('Set-Cookie', `lang=${code}; Path=/; Max-Age=31536000; SameSite=Lax${cookieIsSecure(req, config) ? '; Secure' : ''}`);
    }
    return res.redirect(safeNext(req.body?.next).startsWith('/admin') ? safeNext(req.body?.next) : '/admin', 303);
  }, opts);
}
