// The auth module: registration, login, logout, roles. The core knows nothing about the users table:
// the module plugs in the user loader via app.setUserLoader.
import { normalizeLogin, passwordProblem, safeNext } from './lib.js';

const wantsJson = (req) => String(req.headers['content-type'] ?? '').startsWith('application/json') || String(req.headers.accept ?? '').startsWith('application/json');

export default async function register(app) {
  const { db, router } = app;

  async function registrationOpen() {
    const row = await db.sqlite.get("SELECT value FROM settings WHERE key = 'auth.registration'");
    return row?.value !== '0';
  }

  const page = (req, res, view, data = {}, status = 200) => app.render(req, res, view, { title: app.t(req.lang, `auth.${view}.title`), ...data }, { status });
  const fail = (req, res, view, code, status, data = {}) => {
    const message = app.t(req.lang, `auth.error.${code}`);
    if (wantsJson(req)) return res.json({ error: { status, code, message } }, status);
    return page(req, res, view, { ...data, error: message }, status);
  };
  const done = (req, res, to) => (wantsJson(req) ? res.json({ ok: true, next: to }) : res.redirect(to, 303));

  app.setUserLoader(async (id) => {
    const u = await db.sqlite.get('SELECT id, login, role, blocked FROM users WHERE id = ?', [id]);
    return u ? { id: u.id, login: u.login, role: u.role, blocked: u.blocked === 1 } : undefined;
  });

  router.get('/login', async (req, res) => {
    if (await app.getUser(req)) return res.redirect(safeNext(req.query.next), 302);
    return page(req, res, 'login', { next: safeNext(req.query.next), registration: await registrationOpen() });
  }, { lang: false, noindex: true });

  router.post('/login', async (req, res) => {
    const login = normalizeLogin(req.body?.login);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const next = safeNext(req.body?.next);
    const user = login ? await db.sqlite.get('SELECT id, password_hash, blocked FROM users WHERE login = ?', [login]) : undefined;
    // The check also runs for a nonexistent user (against a dummy hash): the response time does not reveal whether the login exists.
    const ok = await app.verifyPassword(password, user?.password_hash);
    if (!user || !ok || user.blocked === 1) {
      return fail(req, res, 'login', 'credentials', 401, { next, login: typeof req.body?.login === 'string' ? req.body.login.slice(0, 64) : '' });
    }
    req.loginSucceeded();
    await app.createSession(req, res, user.id);
    if (app.needsRehash(user.password_hash)) await db.sqlite.run('UPDATE users SET password_hash = ? WHERE id = ?', [await app.hashPassword(password), user.id]);
    await db.sqlite.run('UPDATE users SET last_login_at = ? WHERE id = ?', [Date.now(), user.id]);
    await app.audit({ userId: user.id, action: 'auth.login', req });
    return done(req, res, next);
  }, { lang: false, loginLimit: true });

  router.post('/logout', async (req, res) => {
    const user = await app.getUser(req);
    await app.destroySession(req, res);
    if (user) await app.audit({ userId: user.id, action: 'auth.logout', req });
    return done(req, res, '/login');
  }, { lang: false });

  router.get('/register', async (req, res) => {
    if (!(await registrationOpen())) return fail(req, res, 'login', 'closed', 403);
    return page(req, res, 'register', {});
  }, { lang: false, noindex: true });

  router.post('/register', async (req, res) => {
    if (!(await registrationOpen())) return fail(req, res, 'register', 'closed', 403);
    const raw = typeof req.body?.login === 'string' ? req.body.login.slice(0, 64) : '';
    const login = normalizeLogin(raw);
    const password = req.body?.password;
    if (!login) return fail(req, res, 'register', 'login_format', 422, { login: raw });
    const problem = passwordProblem(password);
    if (problem) return fail(req, res, 'register', `password_${problem}`, 422, { login: raw });
    if (req.body?.password2 !== undefined && req.body.password2 !== password) return fail(req, res, 'register', 'password_mismatch', 422, { login: raw });
    let id;
    try {
      const hash = await app.hashPassword(password);
      id = (await db.sqlite.run("INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, 'user', ?)", [login, hash, Date.now()])).lastId;
    } catch (err) {
      if (/UNIQUE/i.test(err?.message ?? '')) return fail(req, res, 'register', 'login_taken', 409, { login: raw });
      throw err;
    }
    // We do not call loginSucceeded() here: every registration stays counted against the address, mass-creating accounts is not allowed.
    await app.createSession(req, res, id);
    await app.audit({ userId: id, action: 'auth.register', req });
    return done(req, res, '/');
  }, { lang: false, loginLimit: true });
}
