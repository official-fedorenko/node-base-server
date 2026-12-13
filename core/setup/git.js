// git and npm as external programs. Run without a shell, with a strict list of arguments.
// In tests the implementation can be replaced by an object of the same shape (deps.git, deps.npm).
import { spawn } from 'node:child_process';
import { mkdir, rm, lstat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_OUTPUT = 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_FILES = 20_000;
const MAX_BYTES = 100 * 1024 * 1024;

// Child programs get only what they need to work, without application secrets (.env, SESSION_SECRET, etc.).
const ENV_ALLOW = new Set(['path', 'pathext', 'home', 'userprofile', 'homedrive', 'homepath', 'appdata', 'localappdata', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'tmpdir', 'lang', 'http_proxy', 'https_proxy', 'no_proxy']);
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_ALLOW.has(k.toLowerCase())));
}

/**
 * Kills the child and everything it started (git-remote-https, npm's scripts...). A plain child.kill() leaves the
 * grandchildren running: on Windows taskkill /T walks the tree, elsewhere the child leads its own process group.
 */
export function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    else process.kill(-child.pid, 'SIGKILL');
  } catch { child.kill(); }
}

function run(cmd, args, { cwd, timeout = 120_000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', ...env } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { killTree(child); reject(new Error(`${cmd} did not finish within ${timeout / 1000} s`)); }, timeout);
    child.stdout.on('data', (c) => { if (stdout.length < MAX_OUTPUT) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < MAX_OUTPUT) stderr += c; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `${cmd}: program not found, install it` : e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${cmd} ${args.slice(0, 2).join(' ')}: exit code ${code}${stderr ? `: ${stderr.trim().split('\n').slice(-3).join(' | ')}` : ''}`));
    });
  });
}

// https only, no templates or hooks, no submodules.
const SAFE = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'core.symlinks=false', '-c', 'advice.detachedHead=false'];

/** Symbolic links, too many files and too large a size are forbidden. */
export async function checkTree(dir) {
  let files = 0;
  let bytes = 0;
  async function walk(d) {
    for (const name of await readdir(d)) {
      const p = join(d, name);
      const st = await lstat(p);
      if (st.isSymbolicLink()) throw new Error(`the module contains a symbolic link: ${name}`);
      if (st.isDirectory()) await walk(p);
      else if (++files > MAX_FILES || (bytes += st.size) > MAX_BYTES) throw new Error('the module is too large (more than 20,000 files or 100 MB)');
    }
  }
  await walk(dir);
}

async function finish(dir, sha) {
  await rm(join(dir, '.git'), { recursive: true, force: true, maxRetries: 3 }); // there must be no nested repository
  await checkTree(dir);
  return sha;
}

export const git = {
  /** Repository tags: [{ name, sha }] (for annotated tags the commit is used). */
  async lsRemoteTags(url) {
    const text = await run('git', [...SAFE, 'ls-remote', '--tags', '--', url]);
    const tags = new Map();
    for (const line of text.split('\n')) {
      const m = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
      if (!m) continue;
      if (m[3] || !tags.has(m[2])) tags.set(m[2], m[1]); // "^{}" gives the commit of an annotated tag
    }
    return [...tags].map(([name, sha]) => ({ name, sha }));
  },
  /** SHA of the tip of the main branch. */
  async headSha(url) {
    const text = await run('git', [...SAFE, 'ls-remote', '--', url, 'HEAD']);
    const m = /^([0-9a-f]{40})\tHEAD/m.exec(text);
    if (!m) throw new Error('could not determine the repository HEAD');
    return m[1];
  },
  /** Clones a tag (or HEAD if ref = null) into the empty folder dir, removes .git and returns the commit SHA. */
  async clone(url, ref, dir) {
    await run('git', [...SAFE, 'clone', '--depth', '1', '--no-tags', '--template=', ...(ref ? ['--branch', ref] : []), '--', url, dir]);
    const sha = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
    if (!SHA_RE.test(sha)) throw new Error('git returned an unexpected SHA');
    return finish(dir, sha);
  },
  /** Fetches exactly the given commit (installation from modules.lock). */
  async fetchSha(url, sha, dir) {
    if (!SHA_RE.test(sha)) throw new Error('invalid SHA');
    await mkdir(dir, { recursive: true });
    await run('git', [...SAFE, 'init', '-q', dir]);
    await run('git', [...SAFE, '-C', dir, 'fetch', '--depth', '1', '--no-tags', '--', url, sha]);
    await run('git', [...SAFE, '-C', dir, 'checkout', '-q', '--detach', 'FETCH_HEAD']);
    const got = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
    if (got !== sha) throw new Error(`got commit ${got.slice(0, 12)}, but modules.lock has ${sha.slice(0, 12)}`);
    return finish(dir, got);
  },
};

/** Path to npm-cli.js: npm.cmd fails under spawn without a shell on Windows, so we run the script itself through node. */
export function findNpmCli(env = process.env) {
  const candidates = [];
  if (env.npm_execpath && /npm-cli\.js$/.test(env.npm_execpath)) candidates.push(env.npm_execpath);
  const bin = dirname(process.execPath);
  candidates.push(join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('npm not found: install Node.js together with npm');
  return found;
}

export const npm = {
  /** npm install in folder dir, without install scripts (third-party code is not executed during installation). */
  async install(dir, { lock = false } = {}) {
    await run(process.execPath, [findNpmCli(), 'install', '--ignore-scripts', '--no-audit', '--no-fund', ...(lock ? [] : ['--package-lock=false'])], { cwd: dir, timeout: 300_000 });
  },
  /** Adds a package to the root project dependencies (pg for Postgres). spec: "name@major" from our list. */
  async add(dir, spec) {
    if (!/^[a-z][a-z0-9-]*@\d+$/.test(spec)) throw new Error('npm add: invalid package');
    await run(process.execPath, [findNpmCli(), 'install', '--save', '--ignore-scripts', '--no-audit', '--no-fund', spec], { cwd: dir, timeout: 300_000 });
  },
};
