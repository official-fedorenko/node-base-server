// setup.js commands that work with modules: add, install, update, remove, list, backup.
import { mkdir, rename, rm, writeFile, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readManifests, readEnabledFlags, readManifestJson, validateManifest, ManifestError } from '../modules.js';
import { exists, removeTree } from '../fsutil.js';
import { satisfies, latestTag, compareVersions } from '../semver.js';
import { runMigrations } from '../db/migrate.js';
import { readLock, writeLock, parseSource } from './lock.js';
import { git as realGit, npm as realNpm } from './git.js';
import { backupSqlite } from './backup.js';
import { installFromGithub as installThemeFromGithub, removeTheme, restoreFromLock as restoreThemes, listInstalled as listThemes, ThemeInstallError } from '../themes-install.js';
import { installBundled, installFromGithub, removePack, restoreFromLock, listInstalled, listBundled, LangPackError } from '../langs.js';

export const TEMPLATE_MODULES = new Set(['auth', 'admin']);
const YES = new Set(['y', 'yes', 'д', 'да']);

export const WARNING = 'WARNING: a module runs third-party code with the same privileges as the server and can read .env and the database.\nInstall only modules you trust.';

export class CommandError extends Error {}

/** Command context: config, db, out, prompt, flags, coreVersion, deps (git and npm, replaced in tests). */
const depsOf = (ctx) => ({ git: ctx.deps?.git ?? realGit, npm: ctx.deps?.npm ?? realNpm });

export async function confirm(ctx, question) {
  if (ctx.flags.yes) return true;
  const answer = await ctx.prompt(`${question} (yes/no)`, { def: 'no' });
  if (answer === null) throw new CommandError('Confirmation required: run the command in a terminal or add the --yes flag');
  return YES.has(String(answer).trim().toLowerCase());
}

/** rename with a few retries: on Windows EPERM, EBUSY and EACCES are often transient (a scanner or an editor holds the file). */
export async function renameRetry(from, to, tries = 5) {
  for (let i = 1; ; i++) {
    try { return await rename(from, to); } catch (err) {
      if (i >= tries || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((r) => setTimeout(r, 150 * i));
    }
  }
}
export const tmpName = (prefix) => `.${prefix}-${randomBytes(6).toString('hex')}`; // the module loader skips folders starting with a dot

/**
 * Removes download and failed-swap leftovers (.tmp-*, .bad-*) of crashed runs, older than an hour. ".old-*" is never
 * swept: after a failed restore it may be the only copy of a module (the error message names it).
 */
export async function sweepStale(dir) {
  let names;
  try { names = await readdir(dir); } catch { return; }
  for (const n of names) {
    if (!/^\.(?:tmp|bad)-[0-9a-f]{12}$/.test(n)) continue;
    try { if (Date.now() - (await stat(join(dir, n))).mtimeMs > 3_600_000) await removeTree(join(dir, n)); } catch { /* busy: next time */ }
  }
}

async function readManifestAt(dir) {
  const raw = await readManifestJson(dir, { missing: 'the repository has no module.json', invalid: (e) => `module.json: ${e.message}` });
  return validateManifest(raw, raw !== null && typeof raw === 'object' ? raw.name : undefined);
}

/** Downloads a module into a temporary folder. by: { tag } | { sha }. Returns { dir, manifest, sha, tag }. */
async function fetchModule(ctx, tmpRoot, url, by) {
  const { git } = depsOf(ctx);
  const dir = join(tmpRoot, 'pkg');
  let tag = by.tag ?? null;
  let sha;
  if (by.sha) sha = await git.fetchSha(url, by.sha, dir);
  else {
    if (!tag) {
      const tags = await git.lsRemoteTags(url);
      tag = latestTag(tags.map((t) => t.name)) ?? null; // no tags: take HEAD
    }
    sha = await git.clone(url, tag, dir);
  }
  return { dir, manifest: await readManifestAt(dir), sha, tag };
}

/** Compatibility problems of a new module or a new version. installed: Map(name -> manifest) without the module itself. */
export function compatibilityProblems(manifest, { coreVersion, installed, config, enabled, skipModules = false }) {
  const problems = [];
  if (!satisfies(coreVersion, manifest.core)) problems.push(`requires core ${manifest.core}, but the core version is ${coreVersion}`);
  // skipModules: restoring from a lock on a clean clone; the other modules may not be back yet, and the set was valid when it was locked.
  for (const [dep, range] of skipModules ? [] : Object.entries(manifest.requires)) {
    const m = installed.get(dep);
    if (!m) problems.push(`requires module "${dep}" ${range}, which is not installed`);
    else if (!satisfies(m.version, range)) problems.push(`requires "${dep}" ${range}, installed ${m.version}`);
    else if (enabled.get(dep) === false) problems.push(`module "${dep}" is disabled`);
  }
  if (manifest.db.includes('pg') && !manifest.db.includes('sqlite') && !config.pgUrl) problems.push('Postgres is required (PG_URL is not set)');
  // Already installed modules may depend on the new one.
  for (const m of skipModules ? [] : installed.values()) {
    const need = m.requires[manifest.name];
    if (need && !satisfies(manifest.version, need)) problems.push(`"${m.name}" requires "${manifest.name}" ${need}, but the version is ${manifest.version}`);
  }
  return problems;
}

export async function state(ctx) {
  const { manifests } = await readManifests(ctx.config.dirs.modules);
  const enabled = await readEnabledFlags(ctx.db.sqlite);
  return { installed: new Map([...manifests].map(([n, v]) => [n, v.manifest])), enabled };
}

/** Module npm packages: package.json comes only from module.json (the repository one is overwritten), install, exact versions. */
export async function installNpm(ctx, dir, manifest, exact) {
  const names = Object.keys(manifest.npm);
  if (!names.length) { await rm(join(dir, 'package.json'), { force: true }); return {}; }
  const dependencies = exact ?? manifest.npm;
  await rm(join(dir, '.npmrc'), { force: true }); // third-party npm settings (registry, environment substitutions) are not applied
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }, null, 2) + '\n');
  await depsOf(ctx).npm.install(dir);
  const versions = {};
  for (const pkg of names) {
    const info = JSON.parse(await readFile(join(dir, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8'));
    versions[pkg] = info.version;
  }
  return versions;
}

export async function applyMigrations(ctx, dir, manifest) {
  const applied = [];
  if (manifest.db.includes('sqlite')) applied.push(...await runMigrations(ctx.db.sqlite, { module: manifest.name, dir: join(dir, 'migrations', 'sqlite') }));
  if (manifest.db.includes('pg') && ctx.db.pg) applied.push(...await runMigrations(ctx.db.pg, { module: manifest.name, dir: join(dir, 'migrations', 'pg') }));
  return applied;
}

// Migrations applied by the time of the failure (including those before the failed one) are read from the versions table.
export async function failMessage(ctx, err, name) {
  let applied = [];
  try { applied = (await ctx.db.sqlite.all('SELECT name FROM schema_migrations WHERE module = ? ORDER BY version', [name])).map((r) => r.name); } catch { /* the table may not exist */ }
  return `${err.message}${applied.length ? `\nModule migrations were applied (the tables remain in the database): ${applied.join(', ')}` : ''}`;
}

// --- add -------------------------------------------------------------------------------------
export async function cmdAdd(ctx, args) {
  const { out, config } = ctx;
  if (args.length !== 1) throw new CommandError('Usage: node setup.js add https://github.com/<owner>/<repository>[@tag]');
  const { url, tag } = parseSource(args[0]);
  out(WARNING);
  if (!(await confirm(ctx, `Install the module from ${url}${tag ? `@${tag}` : ''}?`))) { out('Cancelled.'); return 1; }

  const modulesDir = config.dirs.modules;
  await mkdir(modulesDir, { recursive: true });
  await sweepStale(modulesDir);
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
    if (TEMPLATE_MODULES.has(name) || lock.modules[name] || await exists(join(modulesDir, name))) throw new CommandError(`The name "${name}" is already taken`);
    const st = await state(ctx);
    const problems = compatibilityProblems(manifest, { coreVersion: ctx.coreVersion, installed: st.installed, config, enabled: st.enabled });
    if (problems.length) throw new CommandError(`Module "${name}" is not suitable:\n- ${problems.join('\n- ')}`);

    target = join(modulesDir, name);
    await rename(got.dir, target);
    const npmVersions = await installNpm(ctx, target, manifest);
    await applyMigrations(ctx, target, manifest);
    await ctx.db.sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(name) DO UPDATE SET enabled = 1, version = excluded.version, updated_at = excluded.updated_at', [name, manifest.version, Date.now()]);
    lock.modules[name] = { url, tag: got.tag, sha: got.sha, version: manifest.version, npm: npmVersions };
    await writeLock(config.root, lock); // last: a lock write failure is rolled back together with everything else
    out(`Module "${name}" ${manifest.version} installed${got.tag ? ` (tag ${got.tag})` : ' (HEAD, no tags)'}. Restart the server.`);
    return 0;
  } catch (err) {
    if (target) {
      await removeTree(target);
      await ctx.db.sqlite.run('DELETE FROM modules WHERE name = ?', [nameOf]).catch(() => {});
    }
    throw new CommandError(await failMessage(ctx, err, nameOf) + (target ? '\nInstallation cancelled, the module folder was removed.' : ''));
  } finally {
    await removeTree(tmp);
  }
}

// --- install ---------------------------------------------------------------------------------
/**
 * Root dependencies (pg), if the package is listed in package.json. It runs BEFORE the databases are opened
 * (see index.js): on a clean clone with PG_URL set, opening Postgres needs the very package this installs.
 */
export async function installRootDeps(ctx) {
  const { out, config } = ctx;
  const rootPkg = JSON.parse(await readFile(join(config.root, 'package.json'), 'utf8'));
  if (rootPkg.dependencies && Object.keys(rootPkg.dependencies).length && !(await exists(join(config.root, 'node_modules', 'pg')))) {
    out('Installing root dependencies (pg)...');
    await depsOf(ctx).npm.install(config.root, { lock: true });
  }
}

export async function cmdInstall(ctx) {
  const { out, config } = ctx;
  const lock = await readLock(config.root);
  const names = Object.keys(lock.modules);
  const modulesDir = config.dirs.modules;
  await mkdir(modulesDir, { recursive: true });
  await sweepStale(modulesDir);
  let installedCount = 0;
  const todo = [];
  const pkgTodo = []; // modules installed from signed packages: restored from data/packages/
  for (const name of names) {
    if (await exists(join(modulesDir, name))) continue;
    (lock.modules[name].type === 'package' ? pkgTodo : todo).push(name);
  }
  if (todo.length) {
    out(WARNING);
    out('Will be installed from modules.lock:');
    for (const name of todo) { const e = lock.modules[name]; out(`  ${name}  ${e.url}${e.tag ? `@${e.tag}` : ''}  ${e.sha}`); }
    if (!(await confirm(ctx, 'Continue?'))) { out('Cancelled.'); return 1; }
  }
  for (const name of todo) {
    const e = lock.modules[name];
    const tmp = join(modulesDir, tmpName('tmp'));
    await mkdir(tmp);
    let target = null;
    try {
      const got = await fetchModule(ctx, tmp, e.url, { sha: e.sha });
      if (got.manifest.name !== name || got.manifest.version !== e.version) throw new CommandError(`the repository has "${got.manifest.name}" ${got.manifest.version}, but modules.lock has "${name}" ${e.version}`);
      target = join(modulesDir, name);
      await rename(got.dir, target);
      await installNpm(ctx, target, got.manifest, Object.keys(e.npm).length ? e.npm : undefined);
      installedCount++;
      out(`Installed "${name}" ${e.version}`);
    } catch (err) {
      if (target) await removeTree(target);
      throw new CommandError(`"${name}": ${err.message}`);
    } finally {
      await removeTree(tmp);
    }
  }
  // Package modules come after the git ones: a package may require a module that was just restored from git.
  if (pkgTodo.length) {
    const { restorePackages } = await import('./pkg-install.js'); // loaded here: pkg-install imports this file
    installedCount += await restorePackages(ctx, pkgTodo, lock);
  }
  // The modules table: all found modules (the server applies migrations at startup).
  const { installed } = await state(ctx);
  const now = Date.now();
  for (const m of installed.values()) {
    await ctx.db.sqlite.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at', [m.name, m.version, now]);
  }
  out(installedCount ? `Done: ${installedCount} module(s) installed.` : 'All modules from modules.lock are already in place.');
  try {
    const langs = await restoreFromLock(config, { coreVersion: ctx.coreVersion, deps: { git: depsOf(ctx).git } });
    if (langs.length) out(`Language packs installed from langs.lock: ${langs.join(', ')}.`);
  } catch (err) {
    throw new CommandError(`Language packs (langs.lock): ${err.message}`);
  }
  try {
    const themes = await restoreThemes(config, { coreVersion: ctx.coreVersion, deps: { git: depsOf(ctx).git } });
    if (themes.length) out(`Themes installed from themes.lock: ${themes.join(', ')}.`);
  } catch (err) {
    throw new CommandError(`Themes (themes.lock): ${err.message}`);
  }
  return 0;
}

// --- lang ------------------------------------------------------------------------------------
const LANG_HELP = 'Usage: node setup.js lang list | install <code | https://github.com/owner/repository[@tag]> | remove <code>';

/** Language packs: data-only dictionaries (see core/langs.js). They take effect after a restart. */
export async function cmdLang(ctx, args) {
  const { out, config } = ctx;
  const [sub, arg] = args;
  try {
    if (sub === 'list') {
      const installed = await listInstalled(config);
      const have = new Set(installed.map((p) => p.code));
      out('Active languages: ' + config.langs.join(', ') + ' (default: ' + config.defaultLang + ')');
      for (const p of installed) out(`  ${p.code}  ${p.title}  ${p.version}  ${p.source.type === 'github' ? `${p.source.url}${p.source.tag ? `@${p.source.tag}` : ''}` : p.source.type}`);
      const spare = (await listBundled(config)).filter((b) => !have.has(b.code));
      if (spare.length) out('Shipped with the template, not installed: ' + spare.map((b) => `${b.code} (${b.title})`).join(', '));
      return 0;
    }
    if (sub === 'install' && arg) {
      const meta = /^[a-z]{2,3}$/.test(arg)
        ? await installBundled(config, arg, { coreVersion: ctx.coreVersion })
        : await installFromGithub(config, arg, { coreVersion: ctx.coreVersion, deps: { git: depsOf(ctx).git } });
      out(`Language pack "${meta.code}" (${meta.title}) ${meta.version} installed. Restart the server to use it.`);
      return 0;
    }
    if (sub === 'remove' && arg) {
      await removePack(config, arg);
      out(`Language pack "${arg}" removed. Restart the server to apply.`);
      return 0;
    }
  } catch (err) {
    if (err instanceof LangPackError || /Module address|Tag:/.test(err.message)) throw new CommandError(err.message);
    throw err;
  }
  throw new CommandError(LANG_HELP);
}

// --- theme -----------------------------------------------------------------------------------
const THEME_HELP = 'Usage: node setup.js theme list | install <https://github.com/owner/repository[@tag]> | remove <name>';

/** Themes: templates and styles only, no code (see core/themes-install.js). Selecting a theme is done in the admin. */
export async function cmdTheme(ctx, args) {
  const { out, config } = ctx;
  const [sub, arg] = args;
  try {
    if (sub === 'list') {
      const selected = await selectedThemes(ctx);
      for (const t of await listThemes(config)) {
        const src = t.source.type === 'github' ? `${t.source.url}${t.source.tag ? `@${t.source.tag}` : ''}` : t.source.type;
        const used = Object.entries(selected).filter(([, n]) => n === t.name).map(([a]) => a);
        out(`  ${t.name}  ${t.title}  ${t.version}  ${src}${used.length ? `  (in use: ${used.join(', ')})` : ''}`);
      }
      return 0;
    }
    if (sub === 'install' && arg) {
      out('WARNING: a theme controls the HTML of every page. Install themes only from sources you trust.');
      const res = await installThemeFromGithub(config, arg, { coreVersion: ctx.coreVersion, deps: { git: depsOf(ctx).git } });
      out(`Theme "${res.name}" (${res.title}) ${res.version} installed. Select it in the admin panel (/admin/themes).`);
      return 0;
    }
    if (sub === 'remove' && arg) {
      await removeTheme(config, arg, { inUse: Object.values(await selectedThemes(ctx)) });
      out(`Theme "${arg}" removed.`);
      return 0;
    }
  } catch (err) {
    if (err instanceof ThemeInstallError || /Module address|Tag:/.test(err.message)) throw new CommandError(err.message);
    throw err;
  }
  throw new CommandError(THEME_HELP);
}

/** The themes chosen for the site and the admin: { site, admin } (unset slots are the default theme). */
async function selectedThemes(ctx) {
  const out = { site: 'default', admin: 'default' };
  try {
    for (const row of await ctx.db.sqlite.all("SELECT key, value FROM settings WHERE key IN ('theme.site', 'theme.admin')")) out[row.key.slice(6)] = row.value;
  } catch { /* no settings table yet */ }
  return out;
}

// --- update ----------------------------------------------------------------------------------
export async function cmdUpdate(ctx, args) {
  const { out, config } = ctx;
  const lock = await readLock(config.root);
  const names = args.length ? args : Object.keys(lock.modules);
  if (args.length > 1) throw new CommandError('Usage: node setup.js update [name]');
  if (!names.length) { out('There are no external modules: nothing to update.'); return 0; }
  let code = 0;
  for (const name of names) {
    const e = lock.modules[name];
    if (e?.type === 'package') { out(`"${name}" ${e.version} was installed from a package: install a newer package with "node setup.js pkg install <file>".`); continue; }
    if (!e) throw new CommandError(TEMPLATE_MODULES.has(name) ? `"${name}" is part of the template and is updated together with the core, not by the update command` : `Module "${name}" was not installed with the add command`);
    const git = depsOf(ctx).git;
    let newTag = null;
    const tags = await git.lsRemoteTags(e.url);
    newTag = latestTag(tags.map((t) => t.name)) ?? null;
    if (!newTag && e.tag) { out(`"${name}": the repository no longer has suitable tags, update skipped (currently ${e.tag}).`); continue; }
    if (newTag) {
      const cur = (e.tag ?? '').replace(/^v/, '');
      const nxt = newTag.replace(/^v/, '');
      if (e.tag && /^\d+\.\d+\.\d+$/.test(cur) && compareVersions(nxt, cur) <= 0) { out(`"${name}" ${e.version}: no updates.`); continue; }
    } else if ((await git.headSha(e.url)) === e.sha) { out(`"${name}" ${e.version}: no updates.`); continue; }

    out(WARNING);
    if (!(await confirm(ctx, `Update "${name}" ${e.version}${e.tag ? ` (${e.tag})` : ''} to ${newTag ?? 'HEAD'}?`))) { out('Cancelled.'); code = 1; continue; }
    const modulesDir = config.dirs.modules;
    await sweepStale(modulesDir);
    const tmp = join(modulesDir, tmpName('tmp'));
    await mkdir(tmp);
    const target = join(modulesDir, name);
    const old = join(modulesDir, tmpName('old'));
    let swapped = false;
    let oldMoved = false;
    try {
      const got = await fetchModule(ctx, tmp, e.url, { tag: newTag });
      if (got.manifest.name !== name) throw new CommandError(`the repository now contains module "${got.manifest.name}", not "${name}"`);
      const st = await state(ctx);
      st.installed.delete(name);
      const problems = compatibilityProblems(got.manifest, { coreVersion: ctx.coreVersion, installed: st.installed, config, enabled: st.enabled });
      if (problems.length) throw new CommandError(`The update is not suitable:\n- ${problems.join('\n- ')}`);
      await renameRetry(target, old); // Windows: an editor, antivirus or the running server may hold a file for a moment
      oldMoved = true;
      await rename(got.dir, target);
      swapped = true;
      const npmVersions = await installNpm(ctx, target, got.manifest);
      await applyMigrations(ctx, target, got.manifest);
      await ctx.db.sqlite.run('UPDATE modules SET version = ?, updated_at = ? WHERE name = ?', [got.manifest.version, Date.now(), name]);
      lock.modules[name] = { url: e.url, tag: got.tag, sha: got.sha, version: got.manifest.version, npm: npmVersions };
      await writeLock(config.root, lock);
      await removeTree(old);
      out(`"${name}" updated to ${got.manifest.version}. Restart the server.`);
    } catch (err) {
      lock.modules[name] = e; // restore the previous entry in memory (the file is written last)
      await ctx.db.sqlite.run('UPDATE modules SET version = ? WHERE name = ?', [e.version, name]).catch(() => {});
      let restored = oldMoved;
      let restoreError = null;
      if (oldMoved) {
        try {
          // The half-installed new version is moved aside, never deleted before the old one is back in place.
          const bad = join(modulesDir, tmpName('bad'));
          if (swapped) await renameRetry(target, bad);
          await renameRetry(old, target);
          if (swapped) await removeTree(bad).catch(() => {});
        } catch (re) { restored = false; restoreError = re; }
      }
      throw new CommandError(await failMessage(ctx, err, name)
        + (restored ? '\nThe previous module version was restored.' : '')
        + (restoreError ? `\nThe previous version could not be put back automatically (${restoreError.message}). It is in ${old}: move it to ${target} by hand.` : ''));
    } finally {
      await removeTree(tmp);
    }
  }
  return code;
}

// --- remove ----------------------------------------------------------------------------------
export async function cmdRemove(ctx, args) {
  const { out, config } = ctx;
  if (args.length !== 1) throw new CommandError('Usage: node setup.js remove <name> [--purge]');
  const name = args[0];
  if (TEMPLATE_MODULES.has(name)) throw new CommandError(`"${name}" is part of the template. To disable it, switch it off in the admin panel or in the modules table`);
  const lock = await readLock(config.root);
  if (!lock.modules[name]) throw new CommandError(`Module "${name}" was not installed with the add command (delete the project's own modules manually)`);
  const { installed } = await state(ctx);
  const users = [...installed.values()].filter((m) => m.name !== name && name in m.requires).map((m) => m.name);
  if (users.length) throw new CommandError(`Cannot remove "${name}": ${users.join(', ')} depend on it`);
  if (!(await confirm(ctx, `Remove module "${name}"? Tables and data will remain`))) { out('Cancelled.'); return 1; }

  const dir = join(config.dirs.modules, name);
  await removeTree(dir);
  delete lock.modules[name];
  await writeLock(config.root, lock);
  await ctx.db.sqlite.run('DELETE FROM modules WHERE name = ?', [name]);
  out(`Module "${name}" removed. Tables and data were left in place.`);

  if (ctx.flags.purge) {
    const tables = (await ctx.db.sqlite.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'", [`${name.replace(/[%_\\]/g, '\\$&')}\\_%`])).map((r) => r.name);
    const dataDir = join(config.dirs.data, name);
    out('Full data deletion is irreversible. Will be deleted: the folder ' + dataDir + ' (if it exists) and the settings "' + name + '.*".');
    if (tables.length) out(`Tables (${tables.join(', ')}) are not dropped automatically: make a backup (backup) and drop them manually with DROP TABLE.`);
    if (await confirm(ctx, 'Delete the data permanently?')) {
      await removeTree(dataDir);
      await ctx.db.sqlite.run("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'", [`${name.replace(/[%_\\]/g, '\\$&')}.%`]);
      out('Data deleted.');
    } else out('Data kept.');
  }
  return 0;
}

// --- list ------------------------------------------------------------------------------------
export async function cmdList(ctx) {
  const { out, config } = ctx;
  const lock = await readLock(config.root);
  const { installed, enabled } = await state(ctx);
  const names = [...new Set([...installed.keys(), ...Object.keys(lock.modules)])].sort();
  if (!names.length) { out('No modules.'); return 0; }
  for (const name of names) {
    const m = installed.get(name);
    const e = lock.modules[name];
    const source = e?.type === 'package' ? `package (signed by ${e.signer})` : e ? `${e.url}${e.tag ? `@${e.tag}` : ' (HEAD)'}` : TEMPLATE_MODULES.has(name) ? 'template' : 'project module';
    const status = !m ? 'MISSING (run install)' : enabled.get(name) === false ? 'disabled' : 'enabled';
    out(`${name.padEnd(14)} ${(m?.version ?? e?.version ?? '?').padEnd(8)} ${status.padEnd(10)} ${source}`);
  }
  return 0;
}

// --- backup ----------------------------------------------------------------------------------
export async function cmdBackup(ctx) {
  const { file, removed } = await backupSqlite({ db: ctx.db, config: ctx.config });
  ctx.out(`SQLite backup: ${file}`);
  if (removed.length) ctx.out(`Old backups removed: ${removed.length}`);
  ctx.out('The data/files/ files are not part of the backup, copy them separately. Postgres: pg_dump manually.');
  return 0;
}

export const COMMANDS = { add: cmdAdd, install: cmdInstall, update: cmdUpdate, remove: cmdRemove, list: cmdList, backup: cmdBackup, lang: cmdLang, theme: cmdTheme };
