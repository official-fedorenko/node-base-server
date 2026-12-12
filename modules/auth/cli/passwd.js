// node setup.js passwd <login>: password reset. The password is entered with hidden input or taken from ADMIN_PASSWORD.
// All sessions of the user are closed.
import { normalizeLogin, passwordProblem } from '../lib.js';

export default async function passwd(ctx) {
  const { db, prompt, env, out, args } = ctx;
  const login = normalizeLogin(args[0]);
  if (!login) { out('Usage: node setup.js passwd <login>'); return 2; }
  const user = await db.sqlite.get('SELECT id FROM users WHERE login = ?', [login]);
  if (!user) { out(`User "${login}" not found.`); return 1; }

  let password = env.ADMIN_PASSWORD;
  if (password === undefined) {
    password = await prompt('New password', { hidden: true });
    if (password === null) { out('No terminal: set the new password in ADMIN_PASSWORD.'); return 1; }
    if (password !== await prompt('Repeat the password', { hidden: true })) { out('Passwords do not match.'); return 1; }
  }
  if (passwordProblem(password)) { out('Password: at least 8 characters, at most 1024 bytes.'); return 1; }
  const hash = await ctx.hashPassword(password); // the hash is computed before the transaction: waiting inside it is not allowed
  await db.sqlite.tx(async (tx) => {
    await tx.run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, user.id]);
    await tx.run('DELETE FROM sessions WHERE user_id = ?', [user.id]);
    await tx.run("INSERT INTO audit_log (at, user_id, action, target) VALUES (?, NULL, 'auth.passwd', ?)", [Date.now(), login]);
  });
  out(`Password of user "${login}" changed, sessions closed.`);
  return 0;
}
