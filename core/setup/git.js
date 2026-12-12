// git и npm как внешние программы. Запускаются без оболочки, с жёстким списком аргументов.
// Для тестов реализацию можно подменить объектом такой же формы (deps.git, deps.npm).
import { spawn } from 'node:child_process';
import { mkdir, rm, lstat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_OUTPUT = 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_FILES = 20_000;
const MAX_BYTES = 100 * 1024 * 1024;

// Дочерним программам передаётся только нужное для работы, без секретов приложения (.env, SESSION_SECRET и т.п.).
const ENV_ALLOW = new Set(['path', 'pathext', 'home', 'userprofile', 'homedrive', 'homepath', 'appdata', 'localappdata', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'tmpdir', 'lang', 'http_proxy', 'https_proxy', 'no_proxy']);
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_ALLOW.has(k.toLowerCase())));
}

function run(cmd, args, { cwd, timeout = 120_000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, shell: false, windowsHide: true, env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', ...env } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${cmd} не завершился за ${timeout / 1000} с`)); }, timeout);
    child.stdout.on('data', (c) => { if (stdout.length < MAX_OUTPUT) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < MAX_OUTPUT) stderr += c; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `${cmd}: программа не найдена, установите её` : e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${cmd} ${args.slice(0, 2).join(' ')}: код ${code}${stderr ? `: ${stderr.trim().split('\n').slice(-3).join(' | ')}` : ''}`));
    });
  });
}

// Только https, без шаблонов и хуков, без подмодулей.
const SAFE = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'core.symlinks=false', '-c', 'advice.detachedHead=false'];

/** Запрещены символические ссылки, слишком много файлов и слишком большой размер. */
export async function checkTree(dir) {
  let files = 0;
  let bytes = 0;
  async function walk(d) {
    for (const name of await readdir(d)) {
      const p = join(d, name);
      const st = await lstat(p);
      if (st.isSymbolicLink()) throw new Error(`в модуле есть символическая ссылка: ${name}`);
      if (st.isDirectory()) await walk(p);
      else if (++files > MAX_FILES || (bytes += st.size) > MAX_BYTES) throw new Error('модуль слишком большой (больше 20 000 файлов или 100 МБ)');
    }
  }
  await walk(dir);
}

async function finish(dir, sha) {
  await rm(join(dir, '.git'), { recursive: true, force: true, maxRetries: 3 }); // вложенного репозитория быть не должно
  await checkTree(dir);
  return sha;
}

export const git = {
  /** Теги репозитория: [{ name, sha }] (для аннотированных берётся коммит). */
  async lsRemoteTags(url) {
    const text = await run('git', [...SAFE, 'ls-remote', '--tags', '--', url]);
    const tags = new Map();
    for (const line of text.split('\n')) {
      const m = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
      if (!m) continue;
      if (m[3] || !tags.has(m[2])) tags.set(m[2], m[1]); // «^{}» даёт коммит аннотированного тега
    }
    return [...tags].map(([name, sha]) => ({ name, sha }));
  },
  /** SHA верхушки основной ветки. */
  async headSha(url) {
    const text = await run('git', [...SAFE, 'ls-remote', '--', url, 'HEAD']);
    const m = /^([0-9a-f]{40})\tHEAD/m.exec(text);
    if (!m) throw new Error('не удалось определить HEAD репозитория');
    return m[1];
  },
  /** Клонирует тег (или HEAD, если ref = null) в пустую папку dir, убирает .git и возвращает SHA коммита. */
  async clone(url, ref, dir) {
    await run('git', [...SAFE, 'clone', '--depth', '1', '--no-tags', '--template=', ...(ref ? ['--branch', ref] : []), '--', url, dir]);
    const sha = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
    if (!SHA_RE.test(sha)) throw new Error('git вернул странный SHA');
    return finish(dir, sha);
  },
  /** Берёт ровно указанный коммит (установка по modules.lock). */
  async fetchSha(url, sha, dir) {
    if (!SHA_RE.test(sha)) throw new Error('некорректный SHA');
    await mkdir(dir, { recursive: true });
    await run('git', [...SAFE, 'init', '-q', dir]);
    await run('git', [...SAFE, '-C', dir, 'fetch', '--depth', '1', '--no-tags', '--', url, sha]);
    await run('git', [...SAFE, '-C', dir, 'checkout', '-q', '--detach', 'FETCH_HEAD']);
    const got = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
    if (got !== sha) throw new Error(`получен коммит ${got.slice(0, 12)}, а в modules.lock ${sha.slice(0, 12)}`);
    return finish(dir, got);
  },
};

/** Путь к npm-cli.js: npm.cmd на Windows через spawn без оболочки падает, поэтому запускаем сам скрипт через node. */
export function findNpmCli(env = process.env) {
  const candidates = [];
  if (env.npm_execpath && /npm-cli\.js$/.test(env.npm_execpath)) candidates.push(env.npm_execpath);
  const bin = dirname(process.execPath);
  candidates.push(join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('npm не найден: установите Node.js вместе с npm');
  return found;
}

export const npm = {
  /** npm install в папке dir, без скриптов установки (чужой код при установке не выполняется). */
  async install(dir, { lock = false } = {}) {
    await run(process.execPath, [findNpmCli(), 'install', '--ignore-scripts', '--no-audit', '--no-fund', ...(lock ? [] : ['--package-lock=false'])], { cwd: dir, timeout: 300_000 });
  },
  /** Добавляет пакет в зависимости корневого проекта (pg для Postgres). spec: «имя@major» из нашего списка. */
  async add(dir, spec) {
    if (!/^[a-z][a-z0-9-]*@\d+$/.test(spec)) throw new Error('npm add: недопустимый пакет');
    await run(process.execPath, [findNpmCli(), 'install', '--save', '--ignore-scripts', '--no-audit', '--no-fund', spec], { cwd: dir, timeout: 300_000 });
  },
};
