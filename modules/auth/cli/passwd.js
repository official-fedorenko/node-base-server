// node setup.js passwd <логин>: сброс пароля. Пароль вводится скрытым вводом или берётся из ADMIN_PASSWORD.
// Все сессии пользователя закрываются.
import { normalizeLogin, passwordProblem } from '../lib.js';

export default async function passwd(ctx) {
  const { db, prompt, env, out, args } = ctx;
  const login = normalizeLogin(args[0]);
  if (!login) { out('Использование: node setup.js passwd <логин>'); return 2; }
  const user = await db.sqlite.get('SELECT id FROM users WHERE login = ?', [login]);
  if (!user) { out(`Пользователь «${login}» не найден.`); return 1; }

  let password = env.ADMIN_PASSWORD;
  if (password === undefined) {
    password = await prompt('Новый пароль', { hidden: true });
    if (password === null) { out('Нет терминала: задайте новый пароль в ADMIN_PASSWORD.'); return 1; }
    if (password !== await prompt('Повторите пароль', { hidden: true })) { out('Пароли не совпали.'); return 1; }
  }
  if (passwordProblem(password)) { out('Пароль: минимум 8 символов, максимум 1024 байта.'); return 1; }
  const hash = await ctx.hashPassword(password); // хэш считается до транзакции: внутри неё ждать нельзя
  await db.sqlite.tx(async (tx) => {
    await tx.run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, user.id]);
    await tx.run('DELETE FROM sessions WHERE user_id = ?', [user.id]);
    await tx.run("INSERT INTO audit_log (at, user_id, action, target) VALUES (?, NULL, 'auth.passwd', ?)", [Date.now(), login]);
  });
  out(`Пароль пользователя «${login}» изменён, сессии закрыты.`);
  return 0;
}
