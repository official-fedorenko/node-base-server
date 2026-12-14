// setup.js commands. Currently: the setup wizard (no command). Other commands are added later.
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, ConfigError } from '../../config.js';
import { openDatabases } from '../db/index.js';
import { npm as realNpm } from './git.js';
import { existsSync } from 'node:fs';
import { runWizard } from './wizard.js';
import { runModuleSetups, runModuleCommand, hasModuleCommand } from './modules.js';
import { outLog } from '../fsutil.js';
import { coreRelease } from '../semver.js';
import { COMMANDS as BASE_COMMANDS, CommandError, installRootDeps } from './commands.js';
import { cmdPkg } from './pkg-install.js';
import { acquireInstallLock } from './install-lock.js';
import { installBundled, installedCodes, listBundled } from '../langs.js';
import { readFile } from 'node:fs/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMANDS = { ...BASE_COMMANDS, pkg: cmdPkg }; // pkg lives in its own file, which imports commands.js
const PLANNED = Object.keys(COMMANDS);
const LOCKED = new Set(['add', 'update', 'remove', 'install']);

const HELP = `Usage: node setup.js [command] [flags]

Without a command the setup wizard runs: it creates or completes .env (values that are already set
are not overwritten), generates the session secret and applies the core migrations. Running it again is safe.

Wizard flags (the same can be passed through the environment variables PORT, SITE_URL, LANGS, etc.):
  --port, --site-url, --langs, --default-lang, --trust-proxy, --pg-url, --node-env
  --yes, -y    no questions: take values from flags, the environment and .env.example
  --help, -h   this help

Module commands (if the module is installed): passwd <login> — reset a password (auth module).
For a run without a dialog, the first admin's password and the new password are taken from the environment: ADMIN_LOGIN, ADMIN_PASSWORD.
Module and backup commands:
  add <https://github.com/owner/repository[@tag]>   install a module (third-party code: confirmation or --yes required)
  install                install modules from modules.lock (on a clean clone)
  update [name]          update modules with a compatibility check
  remove <name> [--purge] remove a module (data is kept; --purge deletes it after a separate confirmation)
  list                   list modules and their state
  backup                 copy SQLite to data/backup/ (the last BACKUP_KEEP are kept)
  lang list | install <code or GitHub address> | remove <code>   language packs (data only; active after a restart)
  theme list | install <GitHub address> | remove <name>          themes (templates and styles only; selected in the admin)
  pkg keygen | build | verify | install | list | trust            signed module packages (run "pkg" for details)
Package flags: --key <private key file>, --signer <key id>, --out <file>, --force`;

const OPTIONS = {
  port: { type: 'string' },
  'site-url': { type: 'string' },
  langs: { type: 'string' },
  'default-lang': { type: 'string' },
  'trust-proxy': { type: 'string' },
  'pg-url': { type: 'string' },
  'node-env': { type: 'string' },
  key: { type: 'string' },
  signer: { type: 'string' },
  out: { type: 'string' },
  force: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  purge: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

/** Returns the process exit code. The parameters are for tests: root, env, stdin, stdout. */
export async function main(argv, { root = ROOT, env = process.env, stdin = process.stdin, stdout = process.stdout, deps } = {}) {
  const out = (line = '') => { stdout.write(line + '\n'); };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    out(err.message);
    out('Help: node setup.js --help');
    return 2;
  }
  const { values: flags, positionals } = parsed;
  if (flags.help) { out(HELP); return 0; }
  const command = positionals[0];
  if (command && !/^[a-z][a-z0-9-]*$/.test(command)) {
    out(`Unknown command "${command.slice(0, 40)}".`);
    out('Help: node setup.js --help');
    return 2;
  }

  const interactive = !flags.yes && !!stdin.isTTY && !!stdout.isTTY;
  let rl;
  let ask;
  let prompt = async () => null; // without a dialog there are no questions: values come from the environment
  if (interactive) {
    rl = createInterface({ input: stdin, output: stdout });
    const closed = new Promise((_, reject) => rl.once('close', () => reject(new Error('Input interrupted'))));
    closed.catch(() => {}); // the rejection is only handled inside race
    ask = async (label, def) => (await Promise.race([rl.question(`${label} [${def}]: `), closed])).trim();
    // Password input without echo: we print the prompt ourselves and suppress what readline prints.
    rl.mute = false;
    const origWrite = rl._writeToOutput?.bind(rl);
    if (origWrite) rl._writeToOutput = (str) => { if (!rl.mute) origWrite(str); };
    prompt = async (label, { hidden = false, def } = {}) => {
      const text = def === undefined ? `${label}: ` : `${label} [${def}]: `;
      if (hidden) { stdout.write(text); rl.mute = true; }
      try {
        const raw = await Promise.race([rl.question(hidden ? '' : text), closed]);
        const answer = hidden ? raw.replace(/[\r\n]+$/, '') : raw.trim(); // do not trim the password: the login form does not trim it either
        return answer === '' && def !== undefined ? def : answer;
      } finally { if (hidden) { rl.mute = false; stdout.write('\n'); } }
    };
  }

  let db;
  try {
    if (command && !PLANNED.includes(command)) {
      // A module command (e.g. passwd): needs a ready .env and database.
      const config = loadConfig({ root, env });
      if (!(await hasModuleCommand(config, command))) { // a typo must not create data/ and db.sqlite
        out(`Unknown command "${command}" (or the required module is not installed).`);
        out('Help: node setup.js --help');
        return 2;
      }
      db = await openDatabases(config, { ...outLog(out), info() {} }, { pgModule: deps?.pgModule });
      const code = await runModuleCommand(command, { config, db, out, prompt, env, flags, args: positionals.slice(1) });
      if (code === null) { out(`Unknown command "${command}" (or the required module is not installed).`); out('Help: node setup.js --help'); return 2; }
      return code;
    }
    if (command) {
      const config = loadConfig({ root, env, requireSecret: false }); // a clean clone may have no .env
      if (command === 'install') await installRootDeps({ config, out, deps });
      db = await openDatabases(config, { ...outLog(out), info() {} }, { pgModule: deps?.pgModule });
      const coreVersion = coreRelease(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version);
      let release = null;
      try {
        // Commands that change modules/, modules.lock or the module tables run one at a time (with the admin installs too).
        if (LOCKED.has(command) || (command === 'pkg' && positionals[1] === 'install')) release = await acquireInstallLock(config);
        return await COMMANDS[command]({ config, db, out, prompt, flags, coreVersion, deps }, positionals.slice(1));
      } catch (err) {
        if (!(err instanceof CommandError)) throw err;
        out(err.message);
        return 1;
      } finally {
        await release?.();
      }
    }
    const result = await runWizard({ root, flags, env, ask, out });
    out(result.created ? '.env created.' : result.written.length ? '.env updated.' : '.env is already in order, leaving as is.');
    if (result.secretGenerated) out('Session secret (SESSION_SECRET) generated and written to .env.');

    const config = loadConfig({ root, env });
    const log = outLog(out);
    if (config.pgUrl && !existsSync(join(root, 'node_modules', 'pg'))) {
      out('Postgres selected: installing the pg package...');
      await (deps?.npm ?? realNpm).add(root, 'pg@8');
    }
    db = await openDatabases(config, log, { pgModule: deps?.pgModule });
    out('Database ready.');
    // Languages from LANGS that need a dictionary and have a pack shipped with the template: install them.
    const coreVersion = await readFile(join(root, 'package.json'), 'utf8').then((t) => coreRelease(JSON.parse(t).version), () => undefined);
    const have = new Set(installedCodes(config.dirs.langs));
    for (const pack of await listBundled(config)) {
      if (!config.langs.includes(pack.code) || have.has(pack.code)) continue;
      try { await installBundled(config, pack.code, { coreVersion }); out(`Language pack "${pack.code}" (${pack.title}) installed.`); } catch (err) { out(`Language pack "${pack.code}" was not installed: ${err.message}`); }
    }
    const failed = await runModuleSetups({ config, db, out, prompt, env, flags });
    if (failed) { out(`Module setup finished with errors: ${failed}.`); return 1; }
    out();
    out('Done. Start with: npm start');
    return 0;
  } catch (err) {
    out(err instanceof ConfigError ? err.message : `Error: ${err.message}`);
    if (!(err instanceof ConfigError) && env.DEBUG) out(err.stack);
    return 1;
  } finally {
    await db?.close();
    rl?.close();
  }
}
