// The auth module: registration, login, logout, roles. The core knows nothing about the users table:
// the module plugs in the user loader via app.setUserLoader.
import { normalizeLogin, passwordProblem, safeNext } from './lib.js';

const wantsJson = (req) => String(req.headers['content-type'] ?? '').startsWith('application/json') || String(req.headers.accept ?? '').startsWith('application/json');

const fmt = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '');
// Failed "current password" checks on /account/password: per user, in memory (reset on restart). After MAX_FAILS
// failures within the window the form answers 429 until the window ends. Only the password change is blocked, never the login.
const FAIL_WINDOW_MS = 15 * 60_000;
const MAX_FAILS = 5;

export default async function register(app) {
  const { db, router } = app;
  const fails = new Map(); // userId -> { n, at }; capped, oldest entries go first
  const FAILS_MAX = 10_000;
  const failState = (id) => { const f = fails.get(id); if (f && Date.now() - f.at > FAIL_WINDOW_MS) { fails.delete(id); return null; } return f ?? null; };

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
    // The password may have been changed while the slow check ran: a session must not outlive that change.
    const current = await db.sqlite.get('SELECT password_hash FROM users WHERE id = ?', [user.id]);
    if (current?.password_hash !== user.password_hash) {
      return fail(req, res, 'login', 'credentials', 401, { next, login: typeof req.body?.login === 'string' ? req.body.login.slice(0, 64) : '' });
    }
    req.loginSucceeded();
    await app.createSession(req, res, user.id);
    // Conditional: never write a rehash of the old password over a hash that was changed meanwhile.
    if (app.needsRehash(user.password_hash)) await db.sqlite.run('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?', [await app.hashPassword(password), user.id, user.password_hash]);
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

  // --- personal account ---------------------------------------------------------------------
  async function accountPage(req, res, extra = {}, status = 200) {
    const u = await db.sqlite.get('SELECT login, role, created_at, last_login_at FROM users WHERE id = ?', [req.user.id]);
    const sessions = (await app.listUserSessions(req.user.id, req)).map((s) => ({ created: fmt(s.createdAt), expires: fmt(s.expiresAt), current: s.current }));
    const summary = { login: u.login, role: u.role, created: fmt(u.created_at), lastLogin: fmt(u.last_login_at) || '-' };
    return app.render(req, res, 'account', { title: app.t(req.lang, 'auth.account.title'), description: app.t(req.lang, 'auth.account.description'), account: summary, sessions, others: sessions.some((s) => !s.current), ...extra }, { status });
  }
  const accountFail = async (req, res, code, status) => {
    const message = app.t(req.lang, `auth.error.${code}`);
    return accountPage(req, res, { error: message }, status);
  };

  router.get('/account', (req, res) => accountPage(req, res), { private: true, lang: false });

  router.post('/account/password', async (req, res) => {
    const { current, password, password2 } = req.body ?? {};
    const f = failState(req.user.id);
    if (f && f.n >= MAX_FAILS) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((FAIL_WINDOW_MS - (Date.now() - f.at)) / 1000))));
      return accountFail(req, res, 'account_throttled', 429);
    }
    // The attempt is reserved before the slow scrypt check: counting after it would let a burst of parallel
    // requests all pass the throttle above. A correct password gives the attempt back.
    fails.delete(req.user.id); // re-insert: keeps the Map ordered by recency
    fails.set(req.user.id, { n: (f?.n ?? 0) + 1, at: Date.now() });
    if (fails.size > FAILS_MAX) fails.delete(fails.keys().next().value);
    const row = await db.sqlite.get('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    if (typeof current !== 'string' || !row || !(await app.verifyPassword(current, row.password_hash))) {
      return accountFail(req, res, 'account_current', 401);
    }
    const now = failState(req.user.id);
    if (now && now.n > 1) fails.set(req.user.id, { n: now.n - 1, at: now.at });
    else fails.delete(req.user.id);
    const problem = passwordProblem(password);
    if (problem) return accountFail(req, res, `password_${problem}`, 422);
    if (password2 !== password) return accountFail(req, res, 'password_mismatch', 422);
    if (password === current) return accountFail(req, res, 'account_same', 422);
    fails.delete(req.user.id);
    const changed = await db.sqlite.run('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?', [await app.hashPassword(password), req.user.id, row.password_hash]);
    if (!changed.changes) return accountFail(req, res, 'account_current', 409); // the password was changed in parallel: start over
    // Other sessions die first (the current one is kept), then the current one gets a fresh token.
    await app.destroyUserSessions(req.user.id, req);
    await app.createSession(req, res, req.user.id);
    await app.audit({ userId: req.user.id, action: 'auth.password_change', req });
    res.flash('ok', 'auth.account.password_changed');
    return res.redirect('/account', 303);
  }, { private: true, lang: false });

  router.post('/account/sessions', async (req, res) => {
    await app.destroyUserSessions(req.user.id, req);
    await app.audit({ userId: req.user.id, action: 'auth.sessions_revoke', req });
    res.flash('ok', 'auth.account.sessions_revoked');
    return res.redirect('/account', 303);
  }, { private: true, lang: false });
}
