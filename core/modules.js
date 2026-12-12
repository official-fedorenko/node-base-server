// Загрузчик модулей: манифесты, зависимости, порядок, миграции, регистрация маршрутов.
// Модуль, который не удалось загрузить, пропускается (с записью в лог), вместе с зависящими от него.
// Ошибка миграции самого ядра сюда не относится: она останавливает сервер раньше.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { satisfies, validateRange, parseVersion } from './semver.js';
import { runMigrations } from './db/migrate.js';

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
// Версии пакетов npm: только диапазоны вроде ^1.2.3, >=1 <2, 1.x. Источники (git, URL, file:, алиасы) запрещены.
// Обязательна цифра или *: «latest» и «next» это плавающие версии.
const NPM_RANGE_RE = /^(?=.*[0-9*])[0-9A-Za-z.^~<>=*|\s-]{1,100}$/;
const KEYS = new Set(['name', 'version', 'core', 'db', 'requires', 'npm', 'entry', 'setup', 'commands']);
const MAX_MANIFEST_BYTES = 100 * 1024;
const REGISTER_TIMEOUT_MS = 30_000; // сколько ждём загрузку одного модуля (import и register)

export class ManifestError extends Error {
  constructor(problems) {
    super('Манифест модуля: ' + problems.join('; '));
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Путь внутри папки модуля: относительный, без «..», без диска и без обратных слэшей. */
function isSafeModulePath(p) {
  if (typeof p !== 'string' || !p || p.length > 200 || isAbsolute(p) || /[\\:\0]/.test(p)) return false;
  const parts = p.split('/');
  return parts.every((s) => s && s !== '.' && s !== '..') && /\.m?js$/.test(p);
}

/** Проверяет содержимое module.json и возвращает нормализованный (замороженный) манифест. */
export function validateManifest(raw, folder) {
  if (!isPlainObject(raw)) throw new ManifestError(['module.json должен быть объектом']);
  const problems = [];
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) problems.push(`неизвестное поле «${key}»`);

  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) problems.push('name: латиница в нижнем регистре и дефисы');
  else if (raw.name !== folder) problems.push(`name «${raw.name}» не совпадает с папкой «${folder}»`);
  else if (/^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(raw.name)) problems.push(`name «${raw.name}»: имя зарезервировано в Windows`);

  try { parseVersion(raw.version); } catch (e) { problems.push(`version: ${e.message}`); }
  try { validateRange(raw.core); } catch (e) { problems.push(`core: ${e.message}`); }

  const db = raw.db ?? ['sqlite'];
  if (!Array.isArray(db) || !db.length || db.some((d) => d !== 'sqlite' && d !== 'pg') || new Set(db).size !== db.length) {
    problems.push('db: массив из «sqlite» и/или «pg»');
  }

  const requires = raw.requires ?? {};
  if (!isPlainObject(requires)) problems.push('requires: объект «модуль: диапазон»');
  else {
    for (const [dep, range] of Object.entries(requires)) {
      if (!NAME_RE.test(dep)) problems.push(`requires: плохое имя «${dep}»`);
      else if (dep === raw.name) problems.push('requires: модуль не может требовать сам себя');
      try { validateRange(range); } catch (e) { problems.push(`requires.${dep}: ${e.message}`); }
    }
  }

  const npm = raw.npm ?? {};
  if (!isPlainObject(npm)) problems.push('npm: объект «пакет: диапазон»');
  else {
    for (const [pkg, range] of Object.entries(npm)) {
      if (!NPM_NAME_RE.test(pkg) || pkg.length > 214) problems.push(`npm: плохое имя пакета «${pkg.slice(0, 50)}»`);
      if (typeof range !== 'string' || !NPM_RANGE_RE.test(range) || range.trim().startsWith('-')) {
        problems.push(`npm.${pkg.slice(0, 50)}: допустим только диапазон версий (не git, не URL, не file:)`);
      }
    }
  }

  const entry = raw.entry ?? 'index.js';
  if (!isSafeModulePath(entry)) problems.push('entry: относительный путь к .js внутри папки модуля');
  if (raw.setup !== undefined && !isSafeModulePath(raw.setup)) problems.push('setup: относительный путь к .js внутри папки модуля');

  const commands = raw.commands ?? {};
  if (!isPlainObject(commands)) problems.push('commands: объект «команда: путь»');
  else {
    for (const [cmd, path] of Object.entries(commands)) {
      if (!NAME_RE.test(cmd)) problems.push(`commands: плохое имя «${cmd}»`);
      if (!isSafeModulePath(path)) problems.push(`commands.${cmd}: относительный путь к .js внутри папки модуля`);
    }
  }

  if (problems.length) throw new ManifestError(problems);
  return Object.freeze({
    name: raw.name,
    version: raw.version,
    core: raw.core,
    db: Object.freeze([...db]),
    requires: Object.freeze({ ...requires }),
    npm: Object.freeze({ ...npm }),
    entry,
    setup: raw.setup,
    commands: Object.freeze({ ...commands }),
  });
}

/**
 * Читает манифесты всех модулей из папки. Возвращает { manifests: Map(name -> {manifest, dir}), errors: [{name, reason}] }.
 * Папки с недопустимыми именами и с неверным манифестом попадают в errors, остальные грузятся дальше.
 */
export async function readManifests(modulesDir) {
  const manifests = new Map();
  const errors = [];
  let entries;
  try {
    entries = await readdir(modulesDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { manifests, errors };
    throw err;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const name = entry.name;
    if (!NAME_RE.test(name)) { errors.push({ name, reason: 'недопустимое имя папки модуля' }); continue; }
    const dir = join(modulesDir, name);
    try {
      const file = join(dir, 'module.json');
      if ((await stat(file)).size > MAX_MANIFEST_BYTES) throw new ManifestError(['module.json слишком большой']);
      let raw;
      try { raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) {
        throw e instanceof ManifestError ? e : new ManifestError([e.code === 'ENOENT' ? 'нет файла module.json' : `некорректный JSON: ${e.message}`]);
      }
      manifests.set(name, { manifest: validateManifest(raw, name), dir });
    } catch (err) {
      errors.push({ name, reason: err instanceof ManifestError ? err.message : String(err.message ?? err) });
    }
  }
  return { manifests, errors };
}

/** Добавляет в таблицу modules найденные модули (по умолчанию включены) и обновляет версию. */
async function syncModulesTable(sqlite, manifests) {
  await sqlite.tx(async (tx) => {
    const rows = new Map((await tx.all('SELECT name, version FROM modules')).map((r) => [r.name, r.version]));
    const now = Date.now();
    for (const { manifest } of manifests.values()) {
      if (!rows.has(manifest.name)) {
        await tx.run('INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, 1, ?, ?)', [manifest.name, manifest.version, now]);
      } else if (rows.get(manifest.name) !== manifest.version) {
        await tx.run('UPDATE modules SET version = ?, updated_at = ? WHERE name = ?', [manifest.version, now, manifest.name]);
      }
    }
  });
}

/** Порядок загрузки: зависимости раньше зависимых, при равенстве по алфавиту. Возвращает { order, cyclic }. */
export function sortByDependencies(names, requiresOf) {
  const pending = new Set(names);
  const order = [];
  while (pending.size) {
    const ready = [...pending].filter((n) => Object.keys(requiresOf(n)).every((d) => !pending.has(d))).sort();
    if (!ready.length) return { order, cyclic: [...pending].sort() };
    for (const n of ready) { order.push(n); pending.delete(n); }
  }
  return { order, cyclic: [] };
}

/**
 * Загружает модули. app: объект ядра (router, db, log, ...), coreVersion: версия ядра.
 * Для каждого модуля: проверки, миграции, register(app) с временным списком маршрутов и commit.
 * register() и commit() в одном try с таймаутом: любая ошибка или зависание пропускает модуль.
 * Модуль получает app, где router без commit, а setUserLoader и onShutdown откладываются и
 * применяются к настоящему app только после успешной загрузки. Подписки на app.events откатить
 * нельзя: модуль должен делать их в конце register(), когда сбои уже невозможны.
 * Результат заполняет app.modules (тот же объект): { loaded: [имена], skipped: [{name, reason}], manifests }.
 */
export async function loadModules(app, { dir, coreVersion, registerTimeout = REGISTER_TIMEOUT_MS }) {
  const { log } = app;
  const sqlite = app.db?.sqlite;
  if (!sqlite) throw new Error('loadModules: нужна база SQLite (app.db.sqlite)');

  const { manifests, errors } = await readManifests(dir);
  const skipped = errors.map((e) => ({ ...e }));
  for (const e of errors) log.error(`Модуль «${e.name}» пропущен: ${e.reason}`);

  await syncModulesTable(sqlite, manifests);
  const enabled = new Map((await sqlite.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));

  const candidates = [];
  for (const name of manifests.keys()) {
    if (enabled.get(name)) candidates.push(name);
    else { log.info(`Модуль «${name}» выключен`); skipped.push({ name, reason: 'выключен' }); }
  }

  const { order, cyclic } = sortByDependencies(candidates, (n) => manifests.get(n).manifest.requires);
  for (const name of cyclic) {
    skipped.push({ name, reason: 'циклическая зависимость' });
    log.error(`Модуль «${name}» пропущен: циклическая зависимость (${cyclic.join(', ')})`);
  }

  const loaded = [];
  const skip = (name, reason) => {
    skipped.push({ name, reason });
    log.error(`Модуль «${name}» пропущен: ${reason}`);
  };

  for (const name of order) {
    const { manifest, dir: moduleDir } = manifests.get(name);

    if (!satisfies(coreVersion, manifest.core)) { skip(name, `нужно ядро ${manifest.core}, а версия ${coreVersion}`); continue; }

    const missing = Object.entries(manifest.requires).find(([dep, range]) => {
      const depManifest = manifests.get(dep)?.manifest;
      return !loaded.includes(dep) || !satisfies(depManifest.version, range);
    });
    if (missing) {
      const [dep, range] = missing;
      const info = manifests.get(dep);
      const why = !info ? 'не установлен' : !loaded.includes(dep) ? 'не загружен (выключен или пропущен)' : `версия ${info.manifest.version} не подходит`;
      skip(name, `требует «${dep}» ${range}: ${why}`);
      continue;
    }

    const useSqlite = manifest.db.includes('sqlite');
    const usePg = manifest.db.includes('pg');
    if (usePg && !useSqlite && !app.db.pg) { skip(name, 'нужен Postgres, он не подключён'); continue; }

    try {
      if (useSqlite) await runMigrations(sqlite, { module: name, dir: join(moduleDir, 'migrations', 'sqlite') });
      if (usePg && app.db.pg) await runMigrations(app.db.pg, { module: name, dir: join(moduleDir, 'migrations', 'pg') });

      const entryPath = join(moduleDir, manifest.entry);
      const scoped = app.router.scoped();
      let settled = false; // register() завершён успешно
      let abandoned = false; // загрузка провалилась или не уложилась во время
      const deferred = [];
      const later = (fn) => (...args) => {
        if (abandoned) throw new Error(`Модуль «${name}» не загружен: вызов недопустим`);
        if (settled) return fn(...args);
        deferred.push(() => fn(...args));
      };
      const moduleApp = Object.create(app, {
        router: { value: scoped.router, enumerable: true },
        moduleName: { value: name, enumerable: true },
        setUserLoader: { value: later(app.setUserLoader), enumerable: true },
        onShutdown: { value: later(app.onShutdown), enumerable: true },
      });
      let timer;
      try {
        await Promise.race([
          (async () => {
            const imported = await import(pathToFileURL(entryPath).href);
            if (typeof imported.default !== 'function') throw new Error(`${manifest.entry}: нет export default function register(app)`);
            await imported.default(moduleApp);
            scoped.commit();
          })(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`register() не завершился за ${registerTimeout / 1000} с`)), registerTimeout);
          }),
        ]);
        settled = true;
        for (const effect of deferred) effect();
      } catch (err) {
        abandoned = true;
        scoped.abandon();
        throw err;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      skip(name, err?.message ?? String(err));
      if (err?.stack) log.debug(`Модуль «${name}»: ${err.stack}`);
      continue;
    }
    loaded.push(name);
    log.info(`Модуль «${name}» ${manifest.version} загружен`);
  }

  app.modules ??= {};
  Object.assign(app.modules, { loaded, skipped, manifests: new Map([...manifests].map(([n, v]) => [n, v.manifest])) });
  return app.modules;
}

/**
 * Включает или выключает модуль в таблице modules (применяется после перезапуска).
 * Нельзя выключить модуль, от которого зависят другие включённые модули,
 * и включить модуль, чьи зависимости отсутствуют или выключены.
 */
export async function setModuleEnabled(sqlite, manifests, name, enabled) {
  if (!manifests.has(name)) throw new Error(`Модуль «${name}» не установлен`);
  await sqlite.tx(async (tx) => {
    const state = new Map((await tx.all('SELECT name, enabled FROM modules')).map((r) => [r.name, Number(r.enabled) === 1]));
    const isOn = (n) => state.get(n) !== false; // нет записи = будет включён по умолчанию
    if (enabled) {
      const off = Object.keys(manifests.get(name).requires).filter((d) => !manifests.has(d) || !isOn(d));
      if (off.length) throw new Error(`Сначала включите зависимости: ${off.join(', ')}`);
    } else {
      const users = [...manifests.values()].filter((m) => m.name !== name && isOn(m.name) && name in m.requires).map((m) => m.name);
      if (users.length) throw new Error(`Нельзя выключить «${name}»: от него зависят ${users.join(', ')}`);
    }
    await tx.run(
      `INSERT INTO modules (name, enabled, version, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      [name, enabled ? 1 : 0, manifests.get(name).version, Date.now()],
    );
  });
}
