// Хук мастера установки: первый администратор. Пароль вводится скрытым вводом и нигде не хранится.
// Без диалога (CI, Docker): ADMIN_LOGIN (по умолчанию admin) и ADMIN_PASSWORD из окружения.
import { normalizeLogin, passwordProblem } from './lib.js';

export default async function setup(ctx) {
  const { db, prompt, env, out } = ctx;
  const admins = await db.sqlite.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
  if (admins.n > 0) { out('Администратор уже есть, пропускаю.'); return; }

  let login = env.ADMIN_LOGIN ?? 'admin';
  let password = env.ADMIN_PASSWORD;
  if (password === undefined) {
    const asked = await prompt('Логин первого администратора', { def: 'admin' });
    if (asked === null) { out('Администратор не создан: задайте ADMIN_PASSWORD или запустите мастер в терминале.'); return; }
    login = asked;
    for (;;) {
      password = await prompt('Пароль администратора', { hidden: true });
      const problem = passwordProblem(password);
      if (problem) { out(`Пароль не подходит (${problem === 'short' ? 'минимум 8 символов' : 'слишком длинный'}).`); continue; }
      if (password !== await prompt('Повторите пароль', { hidden: true })) { out('Пароли не совпали.'); continue; }
      break;
    }
  }
  const name = normalizeLogin(login);
  if (!name) throw new Error('Логин: 3-32 символа, латиница, цифры, точка, дефис и подчёркивание');
  const problem = passwordProblem(password);
  if (problem) throw new Error('Пароль: минимум 8 символов, максимум 1024 байта');
  try {
    await db.sqlite.run("INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)", [name, await ctx.hashPassword(password), Date.now()]);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new Error(`Логин «${name}» уже занят обычным пользователем`);
    throw err;
  }
  out(`Администратор «${name}» создан.`);
}
