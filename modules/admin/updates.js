// Admin: updates. A signed module package (core/pkg.js) is uploaded, checked and shown for review, and only then installed.
// Who may sign is decided by trust.json on the server (a file, not editable here): a stolen admin session cannot add keys,
// and a package nobody trusted is refused. The install itself is the same code as `node setup.js pkg install`.
// New code is loaded after a restart; if the server runs under a supervisor (SUPERVISED=1, set by deploy/install.sh)
// the page offers a restart button.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { LIMITS, readTrust, sha256 } from '../../core/pkg.js';
import { previewPackage, installPackage, packagesDir } from '../../core/setup/pkg-install.js';
import { readLock } from '../../core/setup/lock.js';
import { CommandError } from '../../core/setup/commands.js';
import { acquireInstallLock } from '../../core/setup/install-lock.js';
import { coreRelease } from '../../core/semver.js';

const TOKEN_RE = /^[0-9a-f]{32}$/;
const INCOMING_TTL_MS = 60 * 60 * 1000;
const INCOMING_MAX_PER_USER = 3; // uploads waiting for a decision

export function registerUpdates(app, { render, back, opts }) {
  const { router, config, log } = app;
  const coreVersion = coreRelease(JSON.parse(readFileSync(join(config.root, 'package.json'), 'utf8')).version);
  const incomingDir = join(packagesDir(config), 'incoming');
  const incoming = new Map(); // token -> { userId, file, sha, at }
  const reasons = new Map(); // admin id -> the reason of the last failure, shown once
  let busy = false; // one installation at a time
  let restartPending = false;
  const supervised = process.env.SUPERVISED === '1';

  const ctx = () => ({ config, db: app.db, out() {}, flags: {}, coreVersion, deps: app.pkgInstallDeps ?? {} }); // deps: replaced in tests

  async function sweepIncoming() {
    const now = Date.now();
    for (const [token, e] of incoming) if (now - e.at > INCOMING_TTL_MS) { incoming.delete(token); await rm(e.file, { force: true }); }
    let names;
    try { names = await readdir(incomingDir); } catch { return; }
    for (const n of names) { // leftovers of a crashed run: not in the map and old
      const f = join(incomingDir, n);
      try { if (!/\.nbspkg$/.test(n) || (Date.now() - (await stat(f)).mtimeMs > INCOMING_TTL_MS && ![...incoming.values()].some((e) => e.file === f))) await rm(f, { force: true }); } catch { /* next time */ }
    }
  }

  const view = (pkg, current, action, problems) => ({
    name: pkg.name, version: pkg.version, signer: pkg.signer, created: pkg.created, current: current ?? '',
    files: pkg.files.length, isUpgrade: action === 'upgrade', isSame: action === 'same', problems, canInstall: action !== 'same' && !problems.length,
    hash: pkg.sha256.slice(0, 16),
  });

  router.get('/admin/updates', async (req, res) => {
    const lock = await readLock(config.root);
    const installed = Object.entries(lock.modules).filter(([, e]) => e.type === 'package')
      .map(([name, e]) => ({ name, version: e.version, signer: e.signer }));
    let keys = [];
    let trustProblem = '';
    try { keys = [...(await readTrust(config.root)).keys()].map((id) => ({ id })); } catch (err) { trustProblem = err.message; }
    const reason = reasons.get(req.user.id) ?? '';
    reasons.delete(req.user.id);
    return render(req, res, 'admin/updates', {
      installed, hasInstalled: installed.length > 0, keys, hasKeys: keys.length > 0, trustProblem,
      restartPending, canRestart: supervised, maxMb: LIMITS.packageBytes / 1024 / 1024,
      toasts: reason ? [{ type: 'error', text: reason }] : [],
    });
  }, opts);

  // The package arrives as the raw request body (the page sends the chosen file with fetch). It is checked at once and kept
  // under a random token until the admin confirms; nothing is installed here.
  router.post('/admin/updates/upload', async (req, res) => {
    if (busy) return res.json({ ok: false, error: app.t(req.lang, 'admin.msg.update_busy') }, 409);
    let buf;
    try { buf = await app.readBody(req, req.bodyLimit); } catch (err) {
      return res.json({ ok: false, error: app.t(req.lang, err.status === 413 ? 'admin.msg.update_too_big' : 'admin.msg.update_read') }, err.status === 413 ? 413 : 400);
    }
    try {
      await sweepIncoming();
      if ([...incoming.values()].filter((e) => e.userId === req.user.id).length >= INCOMING_MAX_PER_USER) return res.json({ ok: false, error: app.t(req.lang, 'admin.msg.update_busy') }, 429);
      const { pkg } = await previewPackage(ctx(), buf);
      await mkdir(incomingDir, { recursive: true });
      const token = randomBytes(16).toString('hex');
      const file = join(incomingDir, `${token}.nbspkg`);
      await writeFile(file, buf, { flag: 'wx' });
      incoming.set(token, { userId: req.user.id, file, sha: sha256(buf), at: Date.now() });
      await app.audit({ userId: req.user.id, action: 'admin.update.upload', target: pkg.name, details: { version: pkg.version, signer: pkg.signer, sha256: pkg.sha256 }, req });
      return res.json({ ok: true, next: `/admin/updates/review/${token}` });
    } catch (err) {
      if (!(err instanceof CommandError)) { log.warn(`Package upload failed: ${err.message}`); return res.json({ ok: false, error: app.t(req.lang, 'admin.msg.update_read') }, 500); }
      return res.json({ ok: false, error: err.message }, 400); // the message is about the package itself (ours, no paths or secrets)
    }
  }, { ...opts, bodyLimit: LIMITS.packageBytes });

  async function takeIncoming(req, token) {
    const e = TOKEN_RE.test(token ?? '') ? incoming.get(token) : undefined;
    if (!e || e.userId !== req.user.id || Date.now() - e.at > INCOMING_TTL_MS) return null;
    return e;
  }

  router.get('/admin/updates/review/:token', async (req, res) => {
    const e = await takeIncoming(req, req.params.token);
    if (!e) return back(res, '/admin/updates', 'update_bad_token');
    let preview;
    try { preview = await previewPackage(ctx(), await readFile(e.file)); } catch (err) {
      reasons.set(req.user.id, err instanceof CommandError ? err.message : app.t(req.lang, 'admin.msg.update_read'));
      return back(res, '/admin/updates', 'update_failed');
    }
    return render(req, res, 'admin/updates_review', { token: req.params.token, ...view(preview.pkg, preview.current, preview.action, preview.problems) });
  }, opts);

  router.post('/admin/updates/install', async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const e = await takeIncoming(req, token);
    if (!e) return back(res, '/admin/updates', 'update_bad_token');
    if (busy) return back(res, '/admin/updates', 'update_busy');
    busy = true;
    let release = null;
    try {
      release = await acquireInstallLock(config); // the CLI takes the same lock
      const buf = await readFile(e.file);
      if (sha256(buf) !== e.sha) return back(res, '/admin/updates', 'update_bad_token'); // the stored file changed: refuse
      const result = await installPackage(ctx(), buf);
      await app.audit({ userId: req.user.id, action: 'admin.update.install', target: result.name, details: { version: result.version, previous: result.previous, status: result.status, sha256: e.sha }, req });
      if (result.status !== 'same') restartPending = true;
      return back(res, '/admin/updates', result.status === 'same' ? 'update_same' : 'update_installed');
    } catch (err) {
      log.warn(`Package installation failed: ${err.message}`);
      reasons.set(req.user.id, err instanceof CommandError ? err.message : app.t(req.lang, 'admin.msg.update_read'));
      return back(res, '/admin/updates', 'update_failed');
    } finally {
      await release?.();
      busy = false;
      incoming.delete(token);
      await rm(e.file, { force: true });
    }
  }, opts);

  router.post('/admin/updates/cancel', async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const e = await takeIncoming(req, token);
    if (e) { incoming.delete(token); await rm(e.file, { force: true }); }
    return res.redirect('/admin/updates', 303);
  }, opts);

  // Restart through the supervisor: a graceful stop (core/app.js) and the service manager starts the server again.
  router.post('/admin/updates/restart', async (req, res) => {
    if (!supervised) return back(res, '/admin/updates', 'update_no_restart');
    await app.audit({ userId: req.user.id, action: 'admin.restart', req });
    restartPending = false;
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 400).unref();
    return back(res, '/admin/updates', 'update_restarting');
  }, opts);
}
