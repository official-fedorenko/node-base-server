// Команды setup.js, работающие с модулями: add, install, update, remove, list, backup.
import { mkdir, rename, rm, writeFile, readFile, stat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readManifests, validateManifest, ManifestError } from '../modules.js';
import { satisfies, latestTag, compareVersions } from '../semver.js';
import { runMigrations } from '../db/migrate.js';
import { readLock, writeLock, parseSource } from './lock.js';
import { git as realGit, npm as realNpm } from './git.js';
import { backupSqlite } from './backup.js';

const TEMPLATE_MODULES = new Set(['auth', 'admin']);
const YES = new Set(['y', 'yes', 'д', 'да']);

const WARNING = 'ВНИМАНИЕ: модуль выполняет чужой код с теми же правами, что и сервер, и может читать .env и базу данных.\nУстанавливайте только модули, которым доверяете.';

export class CommandError extends Error {}

/** Контекст команды: config, db, out, prompt, flags, coreVersion, deps (git и npm, подменяются в тестах). */
const depsOf = (ctx) => ({ git: ctx.deps?.git ?? realGit, npm: ctx.deps?.npm ?? realNpm });

async function confirm(ctx, question) {
  if (ctx.flags.yes) return true;
  const answer = await ctx.prompt(`${question} (yes/no)`, { def: 'no' });
  if (answer === null) throw new CommandError('Нужно подтверждение: запустите команду в терминале или добавьте флаг --yes');
  return YES.has(String(answer).trim().toLowerCase());
}

const tmpName = (prefix) => `.${prefix}-${randomBytes(6).toString('hex')}`; // папки с точкой загрузчик модулей пропускает

async function readManifestAt(dir) {
  let raw;
  try {
    const file = join(dir, 'module.json');
    if ((await stat(file)).size > 100 * 1024) throw new ManifestError(['module.json слишком большой']);
    raw = JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch (e) {
    throw e instanceof ManifestError ? e : new ManifestError([e.code === 'ENOENT' ? 'в репозитории нет module.json' : `module.json: ${e.message}`]);
  }
  return validateManifest(raw, raw !== null && typeof raw === 'object' ? raw.name : undefined);
}

/** Скачивает модуль во временную папку. by: { tag } | { sha }. Возвращает { dir, manifest, sha, tag }. */
async function fetchModule(ctx, tmpRoot, url, by) {
  const { git } = depsOf(ctx);
  const dir = join(tmpRoot, 'pkg');
  let tag = by.tag ?? null;
  let sha;
  if (by.sha) sha = await git.fetchSha(url, by.sha, dir);
  else {
    if (!tag) {
      const tags = await git.lsRemoteTags(url);
      tag = latestTag(tags.map((t) => t.name)) ?? null; // тегов нет: берём HEAD
    }
    sha = await git.clone(url, tag, dir);
  }
  return { dir, manifest: await readManifestAt(dir), sha, tag };
}

/** Проблемы совместимости нового модуля или новой версии. installed: Map(name -> manifest) без самого модуля. */
function compatibilityProblems(manifest, { coreVersion, installed, config, enabled }) {
  const problems = [];
  if (!satisfies(coreVersion, manifest.core)) problems.push(`нужно ядро ${manifest.core}, а версия ядра ${coreVersion}`);
  for (const [dep, range] of Object.entries(manifest.requires)) {
    const m = installed.get(dep);
    if (!m) problems.push(`требуется модуль «${dep}» ${range}, он не установлен`);
    else if (!satisfies(m.version, range)) problems.push(`требуется «${dep}» ${range}, установлена ${m.version}`);
    else if (enabled.get(dep) === false) problems.push(`модуль «${dep}» выключен`);
  }
  if (manifest.db.includes('pg') && !manifest.db.includes('sqlite') && !config.pgUrl) problems.push('нужен Postgres (PG_URL не задан)');
  // От нового модуля могут зависеть уже установленные.
  for (const m of installed.values()) {
    const need = m.requires[manifest.name];
    if (need && !satisfies(manifest.version, need)) problems.push(`«${m.name}» требует «${manifest.name}» ${need}, а версия ${manifest.version}`);
  }
  return problems;
}

async function state(ctx) {
  const { manifests } = await readManifests(ctx.config.dirs.modules);
  const enabled = new Map((await ctx.db.sqlite.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));
  return { installed: new Map([...manifests].map(([n, v]) => [n, v.manifest])), enabled };
}

/** npm-пакеты модуля: package.json только из module.json (репозиторный перезаписывается), установка, точные версии. */
async function installNpm(ctx, dir, manifest, exact) {
  const names = Object.keys(manifest.npm);
  if (!names.length) { await rm(join(dir, 'package.json'), { force: true }); return {}; }
  const dependencies = exact ?? manifest.npm;
  await rm(join(dir, '.npmrc'), { force: true }); // чужие настройки npm (реестр, подстановки из окружения) не применяем
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }, null, 2) + '\n');
  await depsOf(ctx).npm.install(dir);
  const versions = {};
  for (const pkg of names) {
    const info = JSON.parse(await readFile(join(dir, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8'));
    versions[pkg] = info.version;
  }
  return versions;
}

async function applyMigrations(ctx, dir, manifest) {
  const applied = [];
  if (manifest.db.includes('sqlite')) applied.push(...await runMigrations(ctx.db.sqlite, { module: manifest.name, dir: join(dir, 'migrations', 'sqlite') }));
  if (manifest.db.includes('pg') && ctx.db.pg) applied.push(...await runMigrations(ctx.db.pg, { module: manifest.name, dir: join(dir, 'migrations', 'pg') }));
  return applied;
}

// Миграции, применённые к моменту сбоя (в том числе до упавшей), читаются из таблицы версий.
async function failMessage(ctx, err, name) {
  let applied = [];
  try { applied = (await ctx.db.sqlite.all('SELECT name FROM schema_migrations WHERE module = ? ORDER BY version', [name])).map((r) => r.name); } catch { /* таблицы может не быть */ }
  return `${err.message}${applied.length ? `\nМиграции модуля применены (таблицы остались в базе): ${applied.join(', ')}` : ''}`;
}

// --- add -------------------------------------------------------------------------------------
export async function cmdAdd(ctx, args) {
  const { out, config } = ctx;
  if (args.length !== 1) throw new CommandError('Использование: node setup.js add https://github.com/<владелец>/<репозиторий>[@тег]');
  const { url, tag } = parseSource(args[0]);
  out(WARNING);
  if (!(await confirm(ctx, `Установить модуль из ${url}${tag ? `@${tag}` : ''}?`))) { out('Отменено.'); return 1; }

  const modulesDir = config.dirs.modules;
  await mkdir(modulesDir, { recursive: true });
  const tmp = join(modulesDir, tmpName('tmp'));
  await mkdir(tmp);
  let target = null;
  let nameOf = null;
  const lock = await readLock(config.root);
  try {
    const got = await fetchModule(ctx, tmp, url, { tag });
    const { manifest } = got;
    const name = manifest.name;
    nameOf = name;
    if (TEMPLATE_MODULES.has(name) || lock.modules[name] || await exists(join(modulesDir, name))) throw new CommandError(`Имя «${name}» уже занято`);
    const st = await state(ctx);
    const problems = compatibilityProblems(manifest, { coreVersion: ctx.coreVersion, installed: st.installed, config, enabled: st.enabled });
    if (problems.length) throw new CommandError(`Модуль «${name}» не подходит:\n- ${problems.join('\n- ')}`);

    target = join(modulesDir, name);
    await rename(got.dir, target);
    const npmVersions = await installNpm(ctx, target, manifest);
    await applyMigrations(ctx, target, manifest);
    await ctx.db.sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(name) DO UPDATE SET enabled = 1, version = excluded.version, updated_at = excluded.updated_at', [name, manifest.version, Date.now()]);
    lock.modules[name] = { url, tag: got.tag, sha: got.sha, version: manifest.version, npm: npmVersions };
    await writeLock(config.root, lock); // последним: сбой записи lock откатывается вместе с остальным
    out(`Модуль «${name}» ${manifest.version} установлен${got.tag ? ` (тег ${got.tag})` : ' (HEAD, тегов нет)'}. Перезапустите сервер.`);
    return 0;
  } catch (err) {
    if (target) {
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
      await ctx.db.sqlite.run('DELETE FROM modules WHERE name = ?', [nameOf]).catch(() => {});
    }
    throw new CommandError(await failMessage(ctx, err, nameOf) + (target ? '\nУстановка отменена, папка модуля удалена.' : ''));
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

// --- install ---------------------------------------------------------------------------------
export async function cmdInstall(ctx) {
  const { out, config } = ctx;
  const lock = await readLock(config.root);
  const names = Object.keys(lock.modules);
  const modulesDir = config.dirs.modules;
  await mkdir(modulesDir, { recursive: true });
  // Корневые зависимости (pg), если Postgres выбран и пакет записан в package.json.
  const rootPkg = JSON.parse(await readFile(join(config.root, 'package.json'), 'utf8'));
  if (rootPkg.dependencies && Object.keys(rootPkg.dependencies).length && !(await exists(join(config.root, 'node_modules', 'pg')))) {
    out('Устанавливаю корневые зависимости (pg)...');
    await depsOf(ctx).npm.install(config.root, { lock: true });
  }
  let installedCount = 0;
  const todo = [];
  for (const name of names) if (!(await exists(join(modulesDir, name)))) todo.push(name);
  if (todo.length) {
    out(WARNING);
    out('По modules.lock будут установлены:');
    for (const name of todo) { const e = lock.modules[name]; out(`  ${name}  ${e.url}${e.tag ? `@${e.tag}` : ''}  ${e.sha}`); }
    if (!(await confirm(ctx, 'Продолжить?'))) { out('Отменено.'); return 1; }
  }
  for (const name of todo) {
    const e = lock.modules[name];
    const tmp = join(modulesDir, tmpName('tmp'));
    await mkdir(tmp);
    let target = null;
    try {
      const got = await fetchModule(ctx, tmp, e.url, { sha: e.sha });
      if (got.manifest.name !== name || got.manifest.version !== e.version) throw new CommandError(`в репозитории «${got.manifest.name}» ${got.manifest.version}, а в modules.lock «${name}» ${e.version}`);
      target = join(modulesDir, name);
      await rename(got.dir, target);
      await installNpm(ctx, target, got.manifest, Object.keys(e.npm).length ? e.npm : undefined);
      installedCount++;
      out(`Установлен «${name}» ${e.version}`);
    } catch (err) {
      if (target) await rm(target, { recursive: true, force: true, maxRetries: 3 });
      throw new CommandError(`«${name}»: ${err.message}`);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  // Таблица modules: все найденные модули (миграции применит сервер при старте).
  const { installed } = await state(ctx);
  const now = Date.now();
  for (const m of installed.values()) {
    await ctx.db.sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at', [m.name, m.version, now]);
  }
  out(installedCount ? `Готово: установлено модулей ${installedCount}.` : 'Все модули из modules.lock уже на месте.');
  return 0;
}

// --- update ----------------------------------------------------------------------------------
export async function cmdUpdate(ctx, args) {
  const { out, config } = ctx;
  const lock = await readLock(config.root);
  const names = args.length ? args : Object.keys(lock.modules);
  if (args.length > 1) throw new CommandError('Использование: node setup.js update [имя]');
  if (!names.length) { out('Внешних модулей нет: обновлять нечего.'); return 0; }
  let code = 0;
  for (const name of names) {
    const e = lock.modules[name];
    if (!e) throw new CommandError(TEMPLATE_MODULES.has(name) ? `«${name}» входит в шаблон и обновляется вместе с ядром, а не командой update` : `Модуль «${name}» не установлен командой add`);
    const git = depsOf(ctx).git;
    let newTag = null;
    const tags = await git.lsRemoteTags(e.url);
    newTag = latestTag(tags.map((t) => t.name)) ?? null;
    if (!newTag && e.tag) { out(`«${name}»: в репозитории больше нет подходящих тегов, обновление пропущено (сейчас ${e.tag}).`); continue; }
    if (newTag) {
      const cur = (e.tag ?? '').replace(/^v/, '');
      const nxt = newTag.replace(/^v/, '');
      if (e.tag && /^\d+\.\d+\.\d+$/.test(cur) && compareVersions(nxt, cur) <= 0) { out(`«${name}» ${e.version}: обновлений нет.`); continue; }
    } else if ((await git.headSha(e.url)) === e.sha) { out(`«${name}» ${e.version}: обновлений нет.`); continue; }

    out(WARNING);
    if (!(await confirm(ctx, `Обновить «${name}» ${e.version}${e.tag ? ` (${e.tag})` : ''} до ${newTag ?? 'HEAD'}?`))) { out('Отменено.'); code = 1; continue; }
    const modulesDir = config.dirs.modules;
    const tmp = join(modulesDir, tmpName('tmp'));
    await mkdir(tmp);
    const target = join(modulesDir, name);
    const old = join(modulesDir, tmpName('old'));
    let swapped = false;
    let oldMoved = false;
    try {
      const got = await fetchModule(ctx, tmp, e.url, { tag: newTag });
      if (got.manifest.name !== name) throw new CommandError(`в репозитории теперь модуль «${got.manifest.name}», а не «${name}»`);
      const st = await state(ctx);
      st.installed.delete(name);
      const problems = compatibilityProblems(got.manifest, { coreVersion: ctx.coreVersion, installed: st.installed, config, enabled: st.enabled });
      if (problems.length) throw new CommandError(`Обновление не подходит:\n- ${problems.join('\n- ')}`);
      await rename(target, old);
      oldMoved = true;
      await rename(got.dir, target);
      swapped = true;
      const npmVersions = await installNpm(ctx, target, got.manifest);
      await applyMigrations(ctx, target, got.manifest);
      await ctx.db.sqlite.run('UPDATE modules SET version = ?, updated_at = ? WHERE name = ?', [got.manifest.version, Date.now(), name]);
      lock.modules[name] = { url: e.url, tag: got.tag, sha: got.sha, version: got.manifest.version, npm: npmVersions };
      await writeLock(config.root, lock);
      await rm(old, { recursive: true, force: true, maxRetries: 3 });
      out(`«${name}» обновлён до ${got.manifest.version}. Перезапустите сервер.`);
    } catch (err) {
      lock.modules[name] = e; // в памяти возвращаем прежнюю запись (файл пишется последним)
      await ctx.db.sqlite.run('UPDATE modules SET version = ? WHERE name = ?', [e.version, name]).catch(() => {});
      if (oldMoved) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
        await rename(old, target); // возвращаем прежнюю версию
      }
      throw new CommandError(await failMessage(ctx, err, name) + (oldMoved ? '\nПрежняя версия модуля восстановлена.' : ''));
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return code;
}

// --- remove ----------------------------------------------------------------------------------
export async function cmdRemove(ctx, args) {
  const { out, config } = ctx;
  if (args.length !== 1) throw new CommandError('Использование: node setup.js remove <имя> [--purge]');
  const name = args[0];
  if (TEMPLATE_MODULES.has(name)) throw new CommandError(`«${name}» входит в шаблон. Чтобы отключить его, выключите в админке или таблице modules`);
  const lock = await readLock(config.root);
  if (!lock.modules[name]) throw new CommandError(`Модуль «${name}» не установлен командой add (собственные модули проекта удаляйте вручную)`);
  const { installed } = await state(ctx);
  const users = [...installed.values()].filter((m) => m.name !== name && name in m.requires).map((m) => m.name);
  if (users.length) throw new CommandError(`Нельзя удалить «${name}»: от него зависят ${users.join(', ')}`);
  if (!(await confirm(ctx, `Удалить модуль «${name}»? Таблицы и данные останутся`))) { out('Отменено.'); return 1; }

  const dir = join(config.dirs.modules, name);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  delete lock.modules[name];
  await writeLock(config.root, lock);
  await ctx.db.sqlite.run('DELETE FROM modules WHERE name = ?', [name]);
  out(`Модуль «${name}» удалён. Таблицы и данные оставлены.`);

  if (ctx.flags.purge) {
    const tables = (await ctx.db.sqlite.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'", [`${name.replace(/[%_\\]/g, '\\$&')}\\_%`])).map((r) => r.name);
    const dataDir = join(config.dirs.data, name);
    out('Полное удаление данных необратимо. Будут удалены: папка ' + dataDir + ' (если есть) и настройки «' + name + '.*».');
    if (tables.length) out(`Таблицы (${tables.join(', ')}) автоматически не удаляются: сделайте резервную копию (backup) и удалите их вручную командой DROP TABLE.`);
    if (await confirm(ctx, 'Удалить данные безвозвратно?')) {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
      await ctx.db.sqlite.run("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'", [`${name.replace(/[%_\\]/g, '\\$&')}.%`]);
      out('Данные удалены.');
    } else out('Данные оставлены.');
  }
  return 0;
}

// --- list ------------------------------------------------------------------------------------
export async function cmdList(ctx) {
  const { out, config } = ctx;
  const lock = await readLock(config.root);
  const { installed, enabled } = await state(ctx);
  const names = [...new Set([...installed.keys(), ...Object.keys(lock.modules)])].sort();
  if (!names.length) { out('Модулей нет.'); return 0; }
  for (const name of names) {
    const m = installed.get(name);
    const e = lock.modules[name];
    const source = e ? `${e.url}${e.tag ? `@${e.tag}` : ' (HEAD)'}` : TEMPLATE_MODULES.has(name) ? 'шаблон' : 'свой модуль проекта';
    const status = !m ? 'ОТСУТСТВУЕТ (выполните install)' : enabled.get(name) === false ? 'выключен' : 'включён';
    out(`${name.padEnd(14)} ${(m?.version ?? e?.version ?? '?').padEnd(8)} ${status.padEnd(10)} ${source}`);
  }
  return 0;
}

// --- backup ----------------------------------------------------------------------------------
export async function cmdBackup(ctx) {
  const { file, removed } = await backupSqlite({ db: ctx.db, config: ctx.config });
  ctx.out(`Копия SQLite: ${file}`);
  if (removed.length) ctx.out(`Удалены старые копии: ${removed.length}`);
  ctx.out('Файлы data/files/ в копию не входят, копируйте их отдельно. Postgres: pg_dump вручную.');
  return 0;
}

async function exists(p) {
  try { await stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

export const COMMANDS = { add: cmdAdd, install: cmdInstall, update: cmdUpdate, remove: cmdRemove, list: cmdList, backup: cmdBackup };
