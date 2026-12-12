// Setup wizard hook: the first administrator. The password is entered with hidden input and is stored nowhere.
// Without a dialog (CI, Docker): ADMIN_LOGIN (default admin) and ADMIN_PASSWORD from the environment.
import { normalizeLogin, passwordProblem } from './lib.js';

export default async function setup(ctx) {
  const { db, prompt, env, out } = ctx;
  const admins = await db.sqlite.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
  if (admins.n > 0) { out('An administrator already exists, skipping.'); return; }

  let login = env.ADMIN_LOGIN ?? 'admin';
  let password = env.ADMIN_PASSWORD;
  if (password === undefined) {
    const asked = await prompt('First administrator login', { def: 'admin' });
    if (asked === null) { out('Administrator not created: set ADMIN_PASSWORD or run the wizard in a terminal.'); return; }
    login = asked;
    for (;;) {
      password = await prompt('Administrator password', { hidden: true });
      const problem = passwordProblem(password);
      if (problem) { out(`Password is not acceptable (${problem === 'short' ? 'minimum 8 characters' : 'too long'}).`); continue; }
      if (password !== await prompt('Repeat the password', { hidden: true })) { out('Passwords do not match.'); continue; }
      break;
    }
  }
  const name = normalizeLogin(login);
  if (!name) throw new Error('Login: 3-32 characters, Latin letters, digits, dot, hyphen and underscore');
  const problem = passwordProblem(password);
  if (problem) throw new Error('Password: at least 8 characters, at most 1024 bytes');
  try {
    await db.sqlite.run("INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)", [name, await ctx.hashPassword(password), Date.now()]);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new Error(`Login "${name}" is already taken by a regular user`);
    throw err;
  }
  out(`Administrator "${name}" created.`);
}
