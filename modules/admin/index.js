// The admin module: users (block, role, delete), action log, module status.
// Available to the admin role only. All changes go through POST (the core checks CSRF) and are written to the log.
import { registerLanguages } from './languages.js';
import { registerThemes } from './themes.js';
import { registerUpdates } from './updates.js';

const PAGE = 50;
const MESSAGES = new Set(['ok', 'self', 'last_admin', 'not_found', 'bad_role', 'protected', 'module_dep', 'lang_installed', 'lang_removed', 'lang_bad_source', 'lang_failed', 'lang_busy', 'theme_set', 'theme_bad', 'theme_installed', 'theme_removed', 'theme_bad_source', 'theme_failed', 'theme_busy', 'update_installed', 'update_same', 'update_failed', 'update_busy', 'update_bad_token', 'update_restarting', 'update_no_restart']);
const OK_MESSAGES = new Set(['ok', 'lang_installed', 'lang_removed', 'theme_set', 'theme_installed', 'theme_removed', 'update_installed', 'update_same', 'update_restarting']);
const NAME_RE = /^[a-z][a-z0-9-]*$/;
const fmt = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '');
const pageNumber = (q) => { const n = Number(q); return Number.isSafeInteger(n) && n >= 1 && n <= 100000 ? n : 1; };

export default async function register(app) {
  const { db, router } = app;
  const opts = { lang: false, roles: ['admin'], area: 'admin' };

  const render = (req, res, view, data = {}) => {
    return app.render(req, res, view, {
      title: app.t(req.lang, `admin.${view.split('/')[1]}.title`),
      me: req.user,
      // The language switcher of the admin pages (these pages have no language prefix: the choice is a cookie).
      uiLangs: app.config.langs.map((c) => ({ code: c, current: c === req.lang })),
      hasUiLangs: app.config.langs.length > 1,
      here: req.path,
      // Links added by other modules (app.adminLinks): { href, key } with a dictionary key.
      extraLinks: app.adminLinks.map((l) => ({ href: l.href, label: app.t(req.lang, l.key) })),
      ...data,
    });
  };
  // The outcome goes to the next page as a notification (res.flash, see core/flash.js); the address stays clean.
  const back = (res, to, code) => {
    if (!MESSAGES.has(code)) throw new Error(`admin: unknown message code "${code}"`);
    res.flash(OK_MESSAGES.has(code) ? 'ok' : 'error', `admin.msg.${code}`);
    res.redirect(to, 303);
  };

  /** User change: apply(tx, user) returns null on success or a refusal code. All in one transaction. */
  async function changeUser(req, res, action, { guardSelf = true, apply, details }) {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return back(res, '/admin', 'not_found');
    const outcome = await db.sqlite.tx(async (tx) => {
      const user = await tx.get('SELECT id, login, role, blocked FROM users WHERE id = ?', [id]);
      if (!user) return 'not_found';
      if (guardSelf && user.id === req.user.id) return 'self';
      // The site must not be left without its last active administrator.
      if (user.role === 'admin' && user.blocked === 0) {
        const others = await tx.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND blocked = 0 AND id != ?", [id]);
        if (others.n === 0 && (await apply(tx, user, true))) return 'last_admin';
      }
      return (await apply(tx, user, false)) ? 'bad_role' : null;
    });
    if (outcome) return back(res, '/admin', outcome);
    await app.audit({ userId: req.user.id, action, target: String(id), details: details?.(req), req });
    return back(res, '/admin', 'ok');
  }

  registerLanguages(app, { render, back, opts });
  registerThemes(app, { render, back, opts });
  registerUpdates(app, { render, back, opts });

  router.get('/admin', async (req, res) => {
    const page = pageNumber(req.query.page);
    const rows = await db.sqlite.all('SELECT id, login, role, blocked, created_at, last_login_at FROM users ORDER BY id LIMIT ? OFFSET ?', [PAGE + 1, (page - 1) * PAGE]);
    const users = rows.slice(0, PAGE).map((u) => ({ ...u, blocked: u.blocked === 1, isAdmin: u.role === 'admin', isSelf: u.id === req.user.id, created: fmt(u.created_at), lastLogin: fmt(u.last_login_at) }));
    return render(req, res, 'admin/users', { users, page, prev: page - 1, next: page + 1, hasPrev: page > 1, hasNext: rows.length > PAGE });
  }, opts);

  router.post('/admin/users/:id/block', (req, res) => {
    const block = req.body?.blocked === '1';
    return changeUser(req, res, block ? 'admin.user.block' : 'admin.user.unblock', {
      apply: async (tx, user, dry) => { if (dry) return block; await tx.run('UPDATE users SET blocked = ? WHERE id = ?', [block ? 1 : 0, user.id]); if (block) await tx.run('DELETE FROM sessions WHERE user_id = ?', [user.id]); return false; },
    });
  }, opts);

  router.post('/admin/users/:id/role', (req, res) => {
    const role = req.body?.role;
    return changeUser(req, res, 'admin.user.role', {
      details: () => ({ role }),
      apply: async (tx, user, dry) => {
        if (role !== 'user' && role !== 'admin') return true; // dry too: an invalid role is rejected
        if (dry) return role !== 'admin';
        await tx.run('UPDATE users SET role = ? WHERE id = ?', [role, user.id]);
        return false;
      },
    });
  }, opts);

  router.post('/admin/users/:id/delete', (req, res) => {
    let gone = null; // the deleted login goes into the log: it cannot be found by id later
    return changeUser(req, res, 'admin.user.delete', {
    details: () => ({ login: gone }),
    apply: async (tx, user, dry) => { if (dry) return true; gone = user.login; await tx.run('DELETE FROM sessions WHERE user_id = ?', [user.id]); await tx.run('DELETE FROM users WHERE id = ?', [user.id]); return false; },
    });
  }, opts);

  router.get('/admin/log', async (req, res) => {
    const page = pageNumber(req.query.page);
    const rows = await db.sqlite.all(
      'SELECT l.at, l.action, l.target, l.ip, u.login FROM audit_log l LEFT JOIN users u ON u.id = l.user_id ORDER BY l.id DESC LIMIT ? OFFSET ?',
      [PAGE + 1, (page - 1) * PAGE],
    );
    const entries = rows.slice(0, PAGE).map((r) => ({ at: fmt(r.at), action: r.action, target: r.target ?? '', ip: r.ip ?? '', login: r.login ?? '' }));
    return render(req, res, 'admin/log', { entries, page, prev: page - 1, next: page + 1, hasPrev: page > 1, hasNext: rows.length > PAGE });
  }, opts);

  router.get('/admin/modules', async (req, res) => {
    const state = new Map((await db.sqlite.all('SELECT name, enabled FROM modules')).map((r) => [r.name, r.enabled === 1]));
    const loaded = new Set(app.modules.loaded);
    const skipped = new Map(app.modules.skipped.map((s) => [s.name, s.reason]));
    const modules = [...app.modules.manifests.values()].map((m) => ({
      name: m.name, version: m.version, enabled: state.get(m.name) !== false, loaded: loaded.has(m.name),
      problem: skipped.get(m.name) ?? '', canToggle: m.name !== 'admin',
    }));
    return render(req, res, 'admin/modules', { modules });
  }, opts);

  router.post('/admin/modules/:name/toggle', async (req, res) => {
    const name = req.params.name;
    if (!NAME_RE.test(name) || name === 'admin') return back(res, '/admin/modules', 'protected');
    const enable = req.body?.enabled === '1';
    try {
      await app.setModuleEnabled(name, enable);
    } catch (err) {
      app.log.warn(`Module ${name}: ${err.message}`);
      return back(res, '/admin/modules', 'module_dep');
    }
    await app.audit({ userId: req.user.id, action: enable ? 'admin.module.enable' : 'admin.module.disable', target: name, req });
    return back(res, '/admin/modules', 'ok');
  }, opts);
}
