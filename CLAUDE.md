# node-base-server

A stock Node server onto which different systems are layered. A template that is copied into new projects. The GitHub repository has the same name as the folder: `node-base-server` (we create it when the first working version exists).

Owner's working rules (not part of the template, may be removed in project copies): the project's code, comments, documentation and runtime messages are in English; the owner chats with Claude in Russian, so Claude must reply to the owner in Russian; OS Windows 10, shell PowerShell. The sections "What to do first" and "Specifications for start" relate to template development; they can also be removed in project copies. Small details (static files, the `.env` parser, the cookie name, etc.) are decided while writing code and tests.

## Principles

- **The core has no external dependencies:** only built-in Node modules (including `http`, `fs`, `path`, `url`, `crypto`, `node:sqlite`, `node:test`, `events`, `child_process`, `readline`, `os`, `stream`). A root `node_modules` and an entry in the root `package.json` appear only for `pg`, if Postgres is chosen (this is expected). A module's npm packages are installed separately, in `modules/<name>/node_modules` (the general `node_modules/` entry in `.gitignore` covers those too), and are not mixed with the root ones.
- **ESM** (`"type": "module"` in `package.json`). Plain JavaScript, no TypeScript and no frontend frameworks.
- **Node 24 LTS** (minimum 24), `"engines": {"node": ">=24"}` in `package.json`. `node:sqlite` is available in 24 without a flag, but it has Stability 1 (active development): the API may change and it prints an `ExperimentalWarning`. Therefore it is accessed only through the DB adapter.
- **Entry files** (`start.js`, `setup.js`) have no static imports: they check `process.versions.node`, replace `process.emitWarning` so that it skips `ExperimentalWarning` (the type arrives as a string in the second argument, as `options.type`, or as `warning.name`: check all three forms; a `process.on('warning')` listener does not turn the output off), and only then do a dynamic `import()` of the main code: the warning is emitted when `node:sqlite` is loaded, so the replacement must come earlier. We do not use Node flags in `package.json` scripts for this: on an old Node an unknown flag kills the process before our check. `node --test` runs each test file in a child process, so the `test` script is `node test/run.js` (it runs via `run()` from `node:test` with `execArgv: ['--disable-warning=ExperimentalWarning']`, because the `emitWarning` replacement does not apply to child processes; the version check has already passed by that point). The exception is `dev`: `node --watch start.js` (the flag is stable in Node 24, the version check happens in `start.js`).
- **Core version** is stored in `package.json`, starting at 0.1.0. While it is 0.x, modules specify the range `>=0.1.0 <1.0.0`; from 1.0.0 we switch to `^1.0.0`. Node has no built-in semver, so in `core/` we write our own parser for a subset: `^`, `>=`, `>`, `<=`, `<`, an exact version, a space as "and"; no `||` and no `~`. It is used for `core` and `requires` in the manifest and for choosing the latest tag. We do not parse `npm` ranges: they are passed to npm as is. In project copies the core is updated manually (compare with the template and carry over changes); there is no separate core update command.
- Minimalism: beyond the core list below we add nothing. Everything optional is done as a module.
- Tests use the built-in `node:test`, with no dependencies (see "What to do first").
- Project folder names: Latin letters, lowercase, hyphens.
- Running `npm` and `git` from code: on Windows `npm` is `npm.cmd`, and `spawn` without a shell fails on it. We run `npm` via `process.execPath` and the path to `npm-cli.js`: first `process.env.npm_execpath` if set, otherwise by known paths (Windows: `<node folder>\node_modules\npm\bin\npm-cli.js`; Linux and macOS: `../lib/node_modules/npm/bin/npm-cli.js` relative to the folder with `node`). If the file is not found, a clear error. Arguments are validated.

## Template structure (target)

```
package.json     "type": "module", "engines", core version, scripts (start, dev, test)
start.js         entry file: Node version check, then import('./server.js')
server.js        http server, core assembly
setup.js         install wizard and commands (install, add, list, remove, update, backup); module commands (e.g. passwd from auth) are delegated to them via `commands`
config.js        reading .env and settings
.env.example     example settings (.env itself is in .gitignore)
modules.lock     installed external modules (url, tag, SHA, version); committed
langs.lock       installed language packs (shipped or url, tag, SHA); committed
themes.lock      themes installed from GitHub (url, tag, SHA); committed
core/            router, static files, template engine, i18n, sessions, DB layer, module loader, events, logs
modules/         pluggable modules
  auth/          registration, login, roles (in the template; module.json, migrations/, views/, i18n/)
  admin/         minimal admin panel (in the template; module.json, migrations/, views/, i18n/)
i18n/            core dictionaries (<language>.json; English only: other languages are language packs)
packs/           language packs shipped with the template (packs/<code>/pack.json, messages.json)
themes/          themes: themes/<name>/theme.json, views/, public/ (templates and styles only; `default` is stock)
views/           HTML templates (layouts, partials, pages)
public/          static files (css, js, images)
data/            SQLite, data/files/ (files module), data/backup/ (the whole directory is in .gitignore)
logs/            logs (in .gitignore)
test/            tests and test/run.js (runner)
CLAUDE.md, README.md, .gitignore
```

The modules `ws`, `files`, `scheduler` and all future ones are not part of the template: they live in separate repositories and are installed into `modules/` with a command. So that third-party code does not end up in the project repository, `.gitignore` excludes `modules/*` except `auth` and `admin`. A project's own module (not from an external repository) is added to `.gitignore` as `!modules/<name>/`. The `data/` and `logs/` directories are absent on a clean clone: the server and `setup.js` create them themselves (`data/`, `data/files/`, `data/backup/`, `logs/`).

## Core contents

1. HTTP server and router: method and path, parameters (`/users/:id`), JSON and form parsing, JSON responses. Timeouts (`headersTimeout`, `requestTimeout`), handling of `uncaughtException` and `unhandledRejection`.
2. Static files from `public/` with protection against escaping the folder (including `..\`, `%2e%2e`, the null byte, reserved Windows names) and correct types.
3. Config: `.env` and default values.
4. DB layer (SQLite always, Postgres optional) and migrations. The interface is asynchronous.
5. Module loader: manifests, dependencies, order, route registration.
6. Sessions and cookies: the `sessions` table is created by a core migration.
7. Middleware: login check, role-based permissions, request body size limit (a small global one, raised in route options).
8. A single error format, logs to console and file (simple rotation: by day, deletion of files older than N days).
9. Minimal security: headers, CSRF, login attempt limit, scrypt hashing (see "Security").
10. Events between modules (built-in `EventEmitter`).
11. `/health`.
12. Graceful shutdown: close connections and the database and call the modules' `shutdown` hooks.
13. Server-side template engine.
14. i18n multilingual support: language prefix, `hreflang`, `canonical`, `sitemap.xml` and `robots.txt`.

`auth` and `admin` are part of the template as modules, but the core does not depend on them. The core knows nothing about the `users` table: at startup the `auth` module registers `app.setUserLoader(async userId => ({id, role, blocked, ...}))`, and the core uses it to get the user, role and blocked flag from the session. `sessions.user_id` has no foreign key to `users`. The `modules` (name, enabled, version), "action log" and "system settings" tables are created by a core migration. If `auth` is not installed or is disabled, the core has no user loader: all `private` and `roles` routes always respond 401 (there is no redirect to `/login`, it simply does not exist), and a warning is written to the log at startup. At startup the module loader itself adds to the `modules` table every module found in `modules/` that is not there yet (enabled by default): this is how `auth`, `admin` and the project's own modules end up in it. `admin` has `requires: {"auth": ...}` in its manifest, so `auth` cannot be disabled while `admin` is enabled. A task scheduler is not part of the core, it is the `scheduler` module.

## Security

- **Session cookie:** `HttpOnly`, `SameSite=Lax`, lifetime `SESSION_TTL`, a new token on login. `Secure` is enabled by the `COOKIE_SECURE` setting or determined by `X-Forwarded-Proto` when `TRUST_PROXY` is on. The database stores the token hash, not the token itself.
- **CSRF** (GET never changes state). For POST, PUT, PATCH, DELETE:
  1. `Sec-Fetch-Site`: `same-origin` is let through, `cross-site` is rejected;
  2. otherwise check `Origin` (scheme, host and port in full) against `SITE_URL` and `Host` (on local development `localhost:PORT` is allowed);
  3. `Origin: null` is rejected; if there is no `Origin`, look at `Referer`; if there is nothing, the request is rejected.
  
  Requests without `Origin` and `Referer` (for example `curl`) are rejected on `/api/` too: this is a deliberate limitation. API clients outside the browser need a separate mechanism (tokens); it will be done as a module later.
- **Passwords:** only asynchronous `crypto.scrypt`, 16-byte salt, 64-byte key, default parameters N=2^17, r=8, p=1 (`maxmem` is raised accordingly). String format `scrypt$log2N$r$p$salt_base64url$hash_base64url`. On verification the parameters are taken from the string but capped from above (protection against a forged DB record); comparison via `timingSafeEqual`. One hash takes 128·N·r bytes of memory (128 MiB at N=2^17), so parallel logins are limited by a queue.
- **Secrets:** `.env` is in `.gitignore`, `.env.example` is in the repository, the session key `SESSION_SECRET` is generated by `setup.js`.
- **Proxy:** `TRUST_PROXY=N` (number of trusted proxies; 0 is off). `X-Forwarded-*` is honored only when N>0; the client address is taken from `X-Forwarded-For` from the right, as the Nth element.
- **Login attempt limit:** an in-memory counter by IP and by login. Failed attempts on one login increase the response delay rather than blocking (blocking would let someone lock out another person's account). After a restart the counter is reset, which is acceptable.
- **First admin:** created only through `setup.js`, the password is entered with hidden input and is not stored in `.env`. A lost password is reset with the command `node setup.js passwd <login>`.

## Database

- **SQLite (`db.sqlite`)** is always on. We enable WAL, `busy_timeout`, `PRAGMA foreign_keys=ON`. It stores service data: users, roles, sessions, system settings, the module list and state, migration versions, the action log, small module data. It is synchronous, so we do not put heavy analytics in the core and SQLite.
- **Postgres (`db.pg`)** is optional, for large volumes of data. It is enabled by a connection string in `.env`; `pg` is installed only then. Without configuration `db.pg` is absent.
- Both databases work in parallel through a **common asynchronous interface**. SQL stays dialect-specific: the adapter rewrites nothing, placeholders are `?` for SQLite and `$1` for Postgres; in a module, database-dependent SQL lives in separate files.
  - `await db.run(sql, params)` returns `{changes, lastId}` (for Postgres `lastId` is taken from `RETURNING id` if it is in the query);
  - `await db.get(sql, params)` one row or `undefined`;
  - `await db.all(sql, params)` an array of rows;
  - `await db.tx(async tx => { ... })`: the callback receives a `tx` object with the same `run/get/all`; for Postgres it is a separate client from the pool, committed on normal completion, rolled back on exception.
- **Transaction isolation in SQLite.** There is a single connection, so all write operations (both `tx` and plain `db.run`) go through one queue; for the duration of a transaction, queries outside it wait. Inside `tx` you must not wait for third-party operations (network, disk).
- **Migrations:** numbered SQL files in `modules/<name>/migrations/sqlite/001_*.sql` and `.../migrations/pg/001_*.sql` (for the core `core/migrations/sqlite/` and `core/migrations/pg/`). The runner creates the versions table itself (`CREATE TABLE IF NOT EXISTS`) in each database separately, with records prefixed by the module. A module with `db: ["sqlite"]` does not need a `migrations/pg/` folder. They are applied at every startup (only new ones, in ascending number order) and on `add`/`update`. The `sessions`, "action log" and "settings" tables are created by a core migration (prefix `core`), `users` and `roles` by the `auth` migration.
- Data of the two databases cannot be combined in one SQL query. Rule: related data lives in one database. **There is no data transfer between SQLite and Postgres.**
- **SQLite backup:** `node setup.js backup` does `VACUUM INTO` a new file `data/backup/<date-time>.sqlite` (for example `2026-12-12T10-30-00.sqlite`) and keeps the latest N copies (N in the config). The copy contains only the database: the `data/files/` files are not included and are copied separately. Simply copying a SQLite file with WAL is unsafe. The command does not cover Postgres: use `pg_dump` manually for it.

## Modules

- Each system lives in `modules/<name>/` and is plugged in without changing the core: it registers its own routes and logic.
- If a module requires `pg` and Postgres is not connected, the server gives a clear error at startup. A module's routes are collected into a temporary list and applied only after a successful `register()`. If `register()` throws or a module's migration fails at startup, the server skips that module, logs the error and keeps running; modules that depend on it are skipped too. A migration error of the core itself stops the server.
- Enabling and disabling modules takes effect after a restart. A module on which other enabled modules depend cannot be disabled.

### Routes

```
router.get(path, handler, options)   // also post, put, patch, delete
options: { private, roles, noindex, public, bodyLimit, lang, langs, loginLimit }
```

- `private` (default false): requires login. Implies `noindex`.
- `roles`: for example `['admin']`; implies `private`.
- `noindex`: the `X-Robots-Tag: noindex` header. Default false; for JSON responses and error pages the core sets `noindex` itself.
- `public`: goes into `sitemap.xml`. Incompatible with `private`, `noindex` and `lang: false`.
- `bodyLimit`: request body limit for the route (file uploads).
- `lang` (default true): `false` disables the language prefix (login, admin). `/api/*` paths and service paths (see the prefix table) are prefix-free by core rule, the flag is not needed for them; a route under `/api/` without `lang: false` still works without a prefix.
- `langs` (default all from `LANGS`): in which languages the page exists. `hreflang` (in `{{head}}`) and `xhtml:link` in `sitemap.xml` are built from it; `x-default` points to the version in `DEFAULT_LANG`.
- An unauthenticated GET to a `private` page redirects to `/login?next=<path>`; `next` is accepted only as a relative path (open redirect protection). For `/api/*` and non-GET the response is 401.

### Manifest and contract

The `module.json` file in the module folder. Example:

```json
{
  "name": "reports",
  "version": "1.0.0",
  "core": ">=0.1.0 <1.0.0",
  "db": ["sqlite", "pg"],
  "requires": { "files": "^1.0.0" },
  "npm": { "some-pkg": "^2.0.0" },
  "entry": "index.js"
}
```

- `core`: the acceptable range of core versions (the core version is in `package.json`).
- `db`: supported databases (`["sqlite"]`, `["pg"]` or `["sqlite", "pg"]`). SQLite is always there, so `["pg"]` means "the module requires Postgres", and `["sqlite", "pg"]` means "works with either database" (migrations for both are needed).
- `requires`: dependencies on other modules (a PDF reader requires `files`).
- `npm`: packages as "name: range", needed only by this module. If the module's repository has its own `package.json`, there is a single source of dependencies: `module.json`; on install `setup.js` itself writes a minimal `package.json` into the module folder (`{"private": true, "type": "module", "dependencies": {...from module.json}}`), overwriting the repository's one. This way `npm` does not climb to the root `package.json`, and the module's files remain ESM.
- `setup`: an optional install wizard hook, a path to a file with `export default async function setup(ctx)` (`auth` creates the first admin). `ctx = {db, config, log, prompt, hashPassword}`. The hook is called only by the wizard, after migrations are applied.
- `commands`: optional commands for `setup.js`, for example `{"passwd": "cli/passwd.js"}`: `setup.js` delegates such a command to the module; if the module is not installed, it gives a clear error.
- `entry`: the entry point, `export default async function register(app)`.

The `app` object: `server` (http server, for `upgrade`), `router`, `db` (`db.sqlite`, `db.pg` if connected), `events`, `config`, `log`, `t(lang, key, params)`, `render(req, res, view, data)`, `getSession(req)` (returns a `Promise`), `createSession(req, res, userId)`, `destroySession(req, res)`, `hashPassword(p)`, `verifyPassword(p, hash)`, `setUserLoader(fn)`, `addSitemapProvider(fn)`, `onShutdown(fn)`.

The core applies the login attempt limit itself, before calling the login route handler (the route is marked with the `loginLimit: true` option). A module has its own `views/` folders (templates are looked up first in the project's `views/`, then in the module), `i18n/`, `migrations/`.

### Repositories

Each module (`ws`, `files`, `scheduler` and all future ones) lives in a separate repository: the core stays small, and modules are versioned and updated independently. The core, `auth` and `admin` are part of the template; `ws`, `files` and `scheduler` are installed separately.

### Installing modules (only by command, no manual plugging)

`git` and `npm` (it comes with Node) must be installed. Only addresses `https://github.com/<owner>/<repository>` are allowed; other transports (`ext::`, `file://`, `git@...`) and private repositories are not supported. `node setup.js add <url>[@tag]`:
1. shows a warning that the module runs third-party code and asks for confirmation;
2. clones into a temporary folder (without `@tag` it takes the latest tag by our semver parser from `git ls-remote --tags`, or HEAD if there are no tags) and reads `module.json`;
3. checks the name against `^[a-z][a-z0-9-]*$`, that the name is not taken (including `auth` and `admin`), the core version, the dependencies and the availability of the required database;
4. moves it to `modules/<name>/`, removing `.git` from the clone (there must be no nested repository; for `update` the needed SHA is taken from `modules.lock`);
5. installs the npm packages from `module.json` into `modules/<name>/node_modules` with `npm install --ignore-scripts` (with `cwd` in the module folder);
6. applies the module's migrations;
7. writes to `modules.lock` the url, tag, commit SHA, version and the pinned versions of the npm packages; records the module in the `modules` table in SQLite;
8. after a restart the server picks the module up by itself.

If steps 4–7 fail, `add` rolls back what was done: deletes the moved folder and the `modules.lock` entry (tables already created by migrations remain and are listed in the error message).

The other commands: `install` (on a clean clone first installs the root dependencies if `pg` is in `dependencies` of the root `package.json` (there is no `.env` on a clean clone), then all modules from `modules.lock`, and fills the `modules` table), `list`, `update` (with a compatibility check), `remove`, `backup`, `lang` (language packs, see below), `passwd`; `install` also restores the language packs from `langs.lock` and the themes from `themes.lock`. By default `remove` leaves the module's tables and data (including `data/files/`) and deletes them only on a separate explicit confirmation. We do not install modules through the web admin (downloading and running third-party code from a browser is unsafe); the admin only enables/disables and shows status. The one exception is language packs, which are plain data (see "Language packs").

### The files module

Upload, download, list, delete. Files on disk in `data/files/` under a generated id, the original name only in metadata (name, size, owner, permissions) in SQLite. No dependencies, but multipart parsing is complex: boundaries across chunks, nested headers, `filename*=`, streaming to disk, limits (via the route's `bodyLimit`), cleanup on disconnect. This is a separate task with tests; one file per request is a possible start. Reading the contents of formats (PDF, Excel, etc.) is done by separate modules on top of `files`, one per format.

## Template engine and indexing

- Server-side HTML templates in the core, no dependencies. Templates are in `views/`.
- The page is served ready-made; dynamics via JS and API where needed. Template cache in production.
- **Private sections** (login, account, admin) are marked with the `private`/`noindex` flags: the core adds the `X-Robots-Tag: noindex` header. Such sections are **not** added to `Disallow` in `robots.txt`: a robot will not open a private page and will not see the header. `Disallow` in `robots.txt` is only for service paths that should not even be crawled (for example `/api/`).

## Specifications for start

**Template syntax** (a mini-specification, refined in tests):
- `{{name}}`, `{{user.name}}`: output with escaping (always `& < > " '`); values that make up the whole `href` and `src` attribute are additionally checked against a whitelist of schemes (`http`, `https`, `mailto`, relative). Substitutions inside `<script>`, `<style>` and `on*=` attributes are forbidden, except `{{json}}`.
- `{{{raw}}}`: raw output, use only for trusted HTML.
- `{{json data}}`: JSON safe for `<script>` (escaping `<`, `>`, `&`, U+2028/2029). This is the only exception to the ban on substitutions in `<script>`.
- `{{#if cond}}...{{else}}...{{/if}}`, `{{#unless cond}}...{{/unless}}`: a condition on the truthiness of a value, no expressions and no comparisons; roles and the like are passed as boolean flags in the context (`isAdmin`).
- `{{#each items}}...{{else}}...{{/each}}`: a loop; `else` for an empty list; inside `this`, `@index`, `@first`, `@last`, `@root` (the outer context); nested loops are allowed.
- `{{> partial}}`: inserts `views/partials/partial.html` with the current context.
- `{{layout 'name'}}` at the start of a page and `{{@content}}` in `views/layouts/name.html`: puts the page into the layout.
- `{{head}}` in the layout's `<head>`: the core inserts `hreflang`, `canonical` and `title`/`description` from the context here.
- `{{t 'menu.home'}}`, `{{t 'hello' name=user.name}}`: translation by key with parameters. If the key is missing in the needed language, `DEFAULT_LANG` is used; if it is missing there too, the key itself is output and a warning is written to the log.
- Expressions are not evaluated, there is no access to prototypes (`__proto__`, `constructor`).

**Parsing the language prefix of the path** (with several languages in `LANGS`; first the router determines by the path whether there is a route with `lang: false` or a service path):

| Path | Result |
|---|---|
| `/en/about` | language `en`, the router sees `/about` |
| `/en`, `/en/` | canonical form without a trailing slash `/en`; `/en/` redirects 301 to `/en` |
| `/about` (a public page without a prefix) | GET: 301 redirect to `/<DEFAULT_LANG>/about`; non-GET: 404 |
| `/xx/about` (unknown prefix) | 404 |
| `/en/about/` | 301 redirect to `/en/about` (308 for non-GET) |
| `/health`, `/robots.txt`, `/sitemap.xml`, `/sitemap-*.xml`, `/favicon.ico`, static files, `/api/*` | no prefix, no redirect |
| `/ru/admin`, `/ru/login` (routes with `lang: false`) | GET: 301 redirect to `/admin`, `/login`; non-GET: 404 |
| `/admin`, `/login` | no prefix; language from the `lang` cookie (set by the language switcher), otherwise `DEFAULT_LANG` |
| `/` | 302 redirect to `/<DEFAULT_LANG>`; there is no language selection page |

If `LANGS` has one language, there is no prefix at all and all the rules above are off.

## Multilingual support (i18n, in the core)

Almost all projects are multilingual, so i18n lives in the core.

- Config: `LANGS=en,lt,ru`, `DEFAULT_LANG=en`, `SITE_URL=https://example.com` (needed for absolute addresses in `canonical`, `hreflang`, `sitemap.xml`, `robots.txt` and for the CSRF check).
- The language is taken from the first part of the path, see the table above. Routes are not duplicated.
- Dictionaries in `i18n/<language>.json`, flat keys like `menu.home`. Modules bring their own dictionaries in `modules/<name>/i18n/`; a module's keys must start with its name (`files.upload`), otherwise they will collide with others.
- The `lang` variable in templates is for the language switcher; the switcher sets the `lang` cookie.
- A page declares in which languages it exists; `hreflang` (with `x-default`) is output only for them, so there are no links to 404.
- `sitemap.xml` is generated from routes with the `public` flag and providers from `addSitemapProvider`: alternative languages via `xhtml:link` inside the entry; if there are more than 50,000 URLs or the file is larger than 50 MB, an index `sitemap.xml` with a list of files is made.
- There is no automatic redirect by browser language. The redirects of `/` and `/about` without a prefix are permanent (301) or short (302) and lead to one address; this does not bother robots.
- For SEO each language has its own address; everything is translated, including `title` and `description`.

### Themes (core/themes.js)

The look is a theme: `themes/<name>/` with `theme.json` (name = folder, title, version, `kind` site/admin, optional `styles` per area), `views/` and `public/` (served only at `/themes/<name>/`). Never code. Two slots (`theme.site`, `theme.admin` in `settings`), selected in the admin (`/admin/themes`), applied at once; the route option `area: 'admin'` marks admin pages. View lookup: active theme, project `views/`, modules, then the `default` theme (always present, the fallback for a missing choice). Stylesheets declared in `theme.json` are added to `{{head}}` by the core (the template engine forbids substitutions in `<link href>`). Installing themes from GitHub: see "Themes from GitHub". Per-user theme choice (a profile page) is a later step; pages with editable content come as a `pages` module.

Colour modes: `theme.json` may declare `"modes": ["light", "dark"]`; with both, the core sets `data-mode` on `<html>` from the visitor's cookie `mode` (light, dark, auto) and gives the template `hasModes`/`modes`/`modeNext`; the switcher is the partial `mode-switch` posting to the core route `POST /mode`. The visitor picks the mode, the admin picks the theme. There is no separate dark theme.

### Notifications (core/flash.js)

System messages are toasts shown over the page (bottom right in the stock theme), never in the page flow. API: `res.flash(type, key, params)` (signed one-time `flash` cookie, for a redirect; text from the dictionary key), `data.toasts` and the older `message`/`messageOk`/`messageBad` context values of `app.render` (converted by the core). Types: ok, error, info. Themes render them with `{{> toasts}}` in their layouts. Validation errors of a form stay in the form.

### Language packs (core/langs.js)

The template and its modules ship English only. Other interface languages are **language packs**: data, never code. A pack is `pack.json` (`code`, `title`, `version`, optional `core` range) and a flat `messages.json` for the core and all modules. Limits: 2 MB per file, 20,000 keys, 2,000 characters per value, no control characters, no markup (`<` followed by a letter, `/`, `!` or `?`), code of 2-3 Latin letters (`en` built in, `api` reserved). The validator rebuilds the pack from known fields; only these two files are ever read from a downloaded repository.
- Active languages = `LANGS` from `.env` + the codes found in `data/langs/` (`config.js` reads them synchronously at start). Applied after a restart. `i18n.js` loads `data/langs/<code>/messages.json` after the module dictionaries; a broken pack is skipped with a log line.
- Sources: `packs/<code>/` shipped with the template (`ru`, `lt`), or `https://github.com/<owner>/<repository>[@tag]` through the hardened git helper (same address rules as `add`). Installed atomically (a temporary folder, then rename; a failed install keeps the old pack). `langs.lock` is written on install and remove; `setup.js install` restores missing packs (GitHub ones at the locked commit).
- Interfaces: `node setup.js lang list | install <code or address> | remove <code>`; the wizard installs shipped packs for the languages in `LANGS`; the admin page `/admin/languages` (install shipped / from GitHub, remove; one installation at a time; failures are shown once as a flash reason, the URL carries only a code) and the `POST /admin/lang` switcher (a `lang` cookie) for the admin pages.

### Themes from GitHub (core/themes-install.js)

A theme is data and templates, so it is installed like a language pack but never executed. `node setup.js theme list | install <https://github.com/owner/repo[@tag]> | remove <name>` and the form at `/admin/themes` (install and remove, one installation at a time, the failure reason shown once as an error toast, audit `themes.install`/`themes.remove`). Same address rules, hardened git helper and `exclusive()` mutex as language packs. The repository root is the theme folder; the clone goes to a dot-prefixed temporary folder inside `themes/` (skipped by the scanner, swept when stale), the installed copy is **rebuilt** from whitelisted content and swapped in by rename (a failed install keeps an existing theme of that name; `default` is refused as a name and never removable). `themes.lock` (`{themes: {name: {type: "github", url, tag, sha}}}`) is committed; `setup.js install` restores missing themes at the locked SHA. `themes/*` is ignored by git except `themes/default/`.
- Whitelist: `theme.json` (known keys only; `name` ^[a-z][a-z0-9-]{0,31}$, not `default`; `readTheme` rules; optional `core` semver range), `views/**/*.html` (valid UTF-8, must compile with `compileTemplate`; a partial found neither in the theme nor in `default` is not an error because it may come from a module), `public/**` with css, png, jpg, jpeg, gif, svg, webp, ico, woff, woff2, ttf, txt. Regular files only (symlinks, hard links refused), segments `^[A-Za-z0-9][A-Za-z0-9._-]*﻿# node-base-server

A stock Node server onto which different systems are layered. A template that is copied into new projects. The GitHub repository has the same name as the folder: `node-base-server` (we create it when the first working version exists).

Owner's working rules (not part of the template, may be removed in project copies): the project's code, comments, documentation and runtime messages are in English; the owner chats with Claude in Russian, so Claude must reply to the owner in Russian; OS Windows 10, shell PowerShell. The sections "What to do first" and "Specifications for start" relate to template development; they can also be removed in project copies. Small details (static files, the `.env` parser, the cookie name, etc.) are decided while writing code and tests.

## Principles

- **The core has no external dependencies:** only built-in Node modules (including `http`, `fs`, `path`, `url`, `crypto`, `node:sqlite`, `node:test`, `events`, `child_process`, `readline`, `os`, `stream`). A root `node_modules` and an entry in the root `package.json` appear only for `pg`, if Postgres is chosen (this is expected). A module's npm packages are installed separately, in `modules/<name>/node_modules` (the general `node_modules/` entry in `.gitignore` covers those too), and are not mixed with the root ones.
- **ESM** (`"type": "module"` in `package.json`). Plain JavaScript, no TypeScript and no frontend frameworks.
- **Node 24 LTS** (minimum 24), `"engines": {"node": ">=24"}` in `package.json`. `node:sqlite` is available in 24 without a flag, but it has Stability 1 (active development): the API may change and it prints an `ExperimentalWarning`. Therefore it is accessed only through the DB adapter.
- **Entry files** (`start.js`, `setup.js`) have no static imports: they check `process.versions.node`, replace `process.emitWarning` so that it skips `ExperimentalWarning` (the type arrives as a string in the second argument, as `options.type`, or as `warning.name`: check all three forms; a `process.on('warning')` listener does not turn the output off), and only then do a dynamic `import()` of the main code: the warning is emitted when `node:sqlite` is loaded, so the replacement must come earlier. We do not use Node flags in `package.json` scripts for this: on an old Node an unknown flag kills the process before our check. `node --test` runs each test file in a child process, so the `test` script is `node test/run.js` (it runs via `run()` from `node:test` with `execArgv: ['--disable-warning=ExperimentalWarning']`, because the `emitWarning` replacement does not apply to child processes; the version check has already passed by that point). The exception is `dev`: `node --watch start.js` (the flag is stable in Node 24, the version check happens in `start.js`).
- **Core version** is stored in `package.json`, starting at 0.1.0. While it is 0.x, modules specify the range `>=0.1.0 <1.0.0`; from 1.0.0 we switch to `^1.0.0`. Node has no built-in semver, so in `core/` we write our own parser for a subset: `^`, `>=`, `>`, `<=`, `<`, an exact version, a space as "and"; no `||` and no `~`. It is used for `core` and `requires` in the manifest and for choosing the latest tag. We do not parse `npm` ranges: they are passed to npm as is. In project copies the core is updated manually (compare with the template and carry over changes); there is no separate core update command.
- Minimalism: beyond the core list below we add nothing. Everything optional is done as a module.
- Tests use the built-in `node:test`, with no dependencies (see "What to do first").
- Project folder names: Latin letters, lowercase, hyphens.
- Running `npm` and `git` from code: on Windows `npm` is `npm.cmd`, and `spawn` without a shell fails on it. We run `npm` via `process.execPath` and the path to `npm-cli.js`: first `process.env.npm_execpath` if set, otherwise by known paths (Windows: `<node folder>\node_modules\npm\bin\npm-cli.js`; Linux and macOS: `../lib/node_modules/npm/bin/npm-cli.js` relative to the folder with `node`). If the file is not found, a clear error. Arguments are validated.

## Template structure (target)

```
package.json     "type": "module", "engines", core version, scripts (start, dev, test)
start.js         entry file: Node version check, then import('./server.js')
server.js        http server, core assembly
setup.js         install wizard and commands (install, add, list, remove, update, backup); module commands (e.g. passwd from auth) are delegated to them via `commands`
config.js        reading .env and settings
.env.example     example settings (.env itself is in .gitignore)
modules.lock     installed external modules (url, tag, SHA, version); committed
langs.lock       installed language packs (shipped or url, tag, SHA); committed
themes.lock      themes installed from GitHub (url, tag, SHA); committed
core/            router, static files, template engine, i18n, sessions, DB layer, module loader, events, logs
modules/         pluggable modules
  auth/          registration, login, roles (in the template; module.json, migrations/, views/, i18n/)
  admin/         minimal admin panel (in the template; module.json, migrations/, views/, i18n/)
i18n/            core dictionaries (<language>.json; English only: other languages are language packs)
packs/           language packs shipped with the template (packs/<code>/pack.json, messages.json)
themes/          themes: themes/<name>/theme.json, views/, public/ (templates and styles only; `default` is stock)
views/           HTML templates (layouts, partials, pages)
public/          static files (css, js, images)
data/            SQLite, data/files/ (files module), data/backup/ (the whole directory is in .gitignore)
logs/            logs (in .gitignore)
test/            tests and test/run.js (runner)
CLAUDE.md, README.md, .gitignore
```

The modules `ws`, `files`, `scheduler` and all future ones are not part of the template: they live in separate repositories and are installed into `modules/` with a command. So that third-party code does not end up in the project repository, `.gitignore` excludes `modules/*` except `auth` and `admin`. A project's own module (not from an external repository) is added to `.gitignore` as `!modules/<name>/`. The `data/` and `logs/` directories are absent on a clean clone: the server and `setup.js` create them themselves (`data/`, `data/files/`, `data/backup/`, `logs/`).

## Core contents

1. HTTP server and router: method and path, parameters (`/users/:id`), JSON and form parsing, JSON responses. Timeouts (`headersTimeout`, `requestTimeout`), handling of `uncaughtException` and `unhandledRejection`.
2. Static files from `public/` with protection against escaping the folder (including `..\`, `%2e%2e`, the null byte, reserved Windows names) and correct types.
3. Config: `.env` and default values.
4. DB layer (SQLite always, Postgres optional) and migrations. The interface is asynchronous.
5. Module loader: manifests, dependencies, order, route registration.
6. Sessions and cookies: the `sessions` table is created by a core migration.
7. Middleware: login check, role-based permissions, request body size limit (a small global one, raised in route options).
8. A single error format, logs to console and file (simple rotation: by day, deletion of files older than N days).
9. Minimal security: headers, CSRF, login attempt limit, scrypt hashing (see "Security").
10. Events between modules (built-in `EventEmitter`).
11. `/health`.
12. Graceful shutdown: close connections and the database and call the modules' `shutdown` hooks.
13. Server-side template engine.
14. i18n multilingual support: language prefix, `hreflang`, `canonical`, `sitemap.xml` and `robots.txt`.

`auth` and `admin` are part of the template as modules, but the core does not depend on them. The core knows nothing about the `users` table: at startup the `auth` module registers `app.setUserLoader(async userId => ({id, role, blocked, ...}))`, and the core uses it to get the user, role and blocked flag from the session. `sessions.user_id` has no foreign key to `users`. The `modules` (name, enabled, version), "action log" and "system settings" tables are created by a core migration. If `auth` is not installed or is disabled, the core has no user loader: all `private` and `roles` routes always respond 401 (there is no redirect to `/login`, it simply does not exist), and a warning is written to the log at startup. At startup the module loader itself adds to the `modules` table every module found in `modules/` that is not there yet (enabled by default): this is how `auth`, `admin` and the project's own modules end up in it. `admin` has `requires: {"auth": ...}` in its manifest, so `auth` cannot be disabled while `admin` is enabled. A task scheduler is not part of the core, it is the `scheduler` module.

## Security

- **Session cookie:** `HttpOnly`, `SameSite=Lax`, lifetime `SESSION_TTL`, a new token on login. `Secure` is enabled by the `COOKIE_SECURE` setting or determined by `X-Forwarded-Proto` when `TRUST_PROXY` is on. The database stores the token hash, not the token itself.
- **CSRF** (GET never changes state). For POST, PUT, PATCH, DELETE:
  1. `Sec-Fetch-Site`: `same-origin` is let through, `cross-site` is rejected;
  2. otherwise check `Origin` (scheme, host and port in full) against `SITE_URL` and `Host` (on local development `localhost:PORT` is allowed);
  3. `Origin: null` is rejected; if there is no `Origin`, look at `Referer`; if there is nothing, the request is rejected.
  
  Requests without `Origin` and `Referer` (for example `curl`) are rejected on `/api/` too: this is a deliberate limitation. API clients outside the browser need a separate mechanism (tokens); it will be done as a module later.
- **Passwords:** only asynchronous `crypto.scrypt`, 16-byte salt, 64-byte key, default parameters N=2^17, r=8, p=1 (`maxmem` is raised accordingly). String format `scrypt$log2N$r$p$salt_base64url$hash_base64url`. On verification the parameters are taken from the string but capped from above (protection against a forged DB record); comparison via `timingSafeEqual`. One hash takes 128·N·r bytes of memory (128 MiB at N=2^17), so parallel logins are limited by a queue.
- **Secrets:** `.env` is in `.gitignore`, `.env.example` is in the repository, the session key `SESSION_SECRET` is generated by `setup.js`.
- **Proxy:** `TRUST_PROXY=N` (number of trusted proxies; 0 is off). `X-Forwarded-*` is honored only when N>0; the client address is taken from `X-Forwarded-For` from the right, as the Nth element.
- **Login attempt limit:** an in-memory counter by IP and by login. Failed attempts on one login increase the response delay rather than blocking (blocking would let someone lock out another person's account). After a restart the counter is reset, which is acceptable.
- **First admin:** created only through `setup.js`, the password is entered with hidden input and is not stored in `.env`. A lost password is reset with the command `node setup.js passwd <login>`.

## Database

- **SQLite (`db.sqlite`)** is always on. We enable WAL, `busy_timeout`, `PRAGMA foreign_keys=ON`. It stores service data: users, roles, sessions, system settings, the module list and state, migration versions, the action log, small module data. It is synchronous, so we do not put heavy analytics in the core and SQLite.
- **Postgres (`db.pg`)** is optional, for large volumes of data. It is enabled by a connection string in `.env`; `pg` is installed only then. Without configuration `db.pg` is absent.
- Both databases work in parallel through a **common asynchronous interface**. SQL stays dialect-specific: the adapter rewrites nothing, placeholders are `?` for SQLite and `$1` for Postgres; in a module, database-dependent SQL lives in separate files.
  - `await db.run(sql, params)` returns `{changes, lastId}` (for Postgres `lastId` is taken from `RETURNING id` if it is in the query);
  - `await db.get(sql, params)` one row or `undefined`;
  - `await db.all(sql, params)` an array of rows;
  - `await db.tx(async tx => { ... })`: the callback receives a `tx` object with the same `run/get/all`; for Postgres it is a separate client from the pool, committed on normal completion, rolled back on exception.
- **Transaction isolation in SQLite.** There is a single connection, so all write operations (both `tx` and plain `db.run`) go through one queue; for the duration of a transaction, queries outside it wait. Inside `tx` you must not wait for third-party operations (network, disk).
- **Migrations:** numbered SQL files in `modules/<name>/migrations/sqlite/001_*.sql` and `.../migrations/pg/001_*.sql` (for the core `core/migrations/sqlite/` and `core/migrations/pg/`). The runner creates the versions table itself (`CREATE TABLE IF NOT EXISTS`) in each database separately, with records prefixed by the module. A module with `db: ["sqlite"]` does not need a `migrations/pg/` folder. They are applied at every startup (only new ones, in ascending number order) and on `add`/`update`. The `sessions`, "action log" and "settings" tables are created by a core migration (prefix `core`), `users` and `roles` by the `auth` migration.
- Data of the two databases cannot be combined in one SQL query. Rule: related data lives in one database. **There is no data transfer between SQLite and Postgres.**
- **SQLite backup:** `node setup.js backup` does `VACUUM INTO` a new file `data/backup/<date-time>.sqlite` (for example `2026-12-12T10-30-00.sqlite`) and keeps the latest N copies (N in the config). The copy contains only the database: the `data/files/` files are not included and are copied separately. Simply copying a SQLite file with WAL is unsafe. The command does not cover Postgres: use `pg_dump` manually for it.

## Modules

- Each system lives in `modules/<name>/` and is plugged in without changing the core: it registers its own routes and logic.
- If a module requires `pg` and Postgres is not connected, the server gives a clear error at startup. A module's routes are collected into a temporary list and applied only after a successful `register()`. If `register()` throws or a module's migration fails at startup, the server skips that module, logs the error and keeps running; modules that depend on it are skipped too. A migration error of the core itself stops the server.
- Enabling and disabling modules takes effect after a restart. A module on which other enabled modules depend cannot be disabled.

### Routes

```
router.get(path, handler, options)   // also post, put, patch, delete
options: { private, roles, noindex, public, bodyLimit, lang, langs, loginLimit }
```

- `private` (default false): requires login. Implies `noindex`.
- `roles`: for example `['admin']`; implies `private`.
- `noindex`: the `X-Robots-Tag: noindex` header. Default false; for JSON responses and error pages the core sets `noindex` itself.
- `public`: goes into `sitemap.xml`. Incompatible with `private`, `noindex` and `lang: false`.
- `bodyLimit`: request body limit for the route (file uploads).
- `lang` (default true): `false` disables the language prefix (login, admin). `/api/*` paths and service paths (see the prefix table) are prefix-free by core rule, the flag is not needed for them; a route under `/api/` without `lang: false` still works without a prefix.
- `langs` (default all from `LANGS`): in which languages the page exists. `hreflang` (in `{{head}}`) and `xhtml:link` in `sitemap.xml` are built from it; `x-default` points to the version in `DEFAULT_LANG`.
- An unauthenticated GET to a `private` page redirects to `/login?next=<path>`; `next` is accepted only as a relative path (open redirect protection). For `/api/*` and non-GET the response is 401.

### Manifest and contract

The `module.json` file in the module folder. Example:

```json
{
  "name": "reports",
  "version": "1.0.0",
  "core": ">=0.1.0 <1.0.0",
  "db": ["sqlite", "pg"],
  "requires": { "files": "^1.0.0" },
  "npm": { "some-pkg": "^2.0.0" },
  "entry": "index.js"
}
```

- `core`: the acceptable range of core versions (the core version is in `package.json`).
- `db`: supported databases (`["sqlite"]`, `["pg"]` or `["sqlite", "pg"]`). SQLite is always there, so `["pg"]` means "the module requires Postgres", and `["sqlite", "pg"]` means "works with either database" (migrations for both are needed).
- `requires`: dependencies on other modules (a PDF reader requires `files`).
- `npm`: packages as "name: range", needed only by this module. If the module's repository has its own `package.json`, there is a single source of dependencies: `module.json`; on install `setup.js` itself writes a minimal `package.json` into the module folder (`{"private": true, "type": "module", "dependencies": {...from module.json}}`), overwriting the repository's one. This way `npm` does not climb to the root `package.json`, and the module's files remain ESM.
- `setup`: an optional install wizard hook, a path to a file with `export default async function setup(ctx)` (`auth` creates the first admin). `ctx = {db, config, log, prompt, hashPassword}`. The hook is called only by the wizard, after migrations are applied.
- `commands`: optional commands for `setup.js`, for example `{"passwd": "cli/passwd.js"}`: `setup.js` delegates such a command to the module; if the module is not installed, it gives a clear error.
- `entry`: the entry point, `export default async function register(app)`.

The `app` object: `server` (http server, for `upgrade`), `router`, `db` (`db.sqlite`, `db.pg` if connected), `events`, `config`, `log`, `t(lang, key, params)`, `render(req, res, view, data)`, `getSession(req)` (returns a `Promise`), `createSession(req, res, userId)`, `destroySession(req, res)`, `hashPassword(p)`, `verifyPassword(p, hash)`, `setUserLoader(fn)`, `addSitemapProvider(fn)`, `onShutdown(fn)`.

The core applies the login attempt limit itself, before calling the login route handler (the route is marked with the `loginLimit: true` option). A module has its own `views/` folders (templates are looked up first in the project's `views/`, then in the module), `i18n/`, `migrations/`.

### Repositories

Each module (`ws`, `files`, `scheduler` and all future ones) lives in a separate repository: the core stays small, and modules are versioned and updated independently. The core, `auth` and `admin` are part of the template; `ws`, `files` and `scheduler` are installed separately.

### Installing modules (only by command, no manual plugging)

`git` and `npm` (it comes with Node) must be installed. Only addresses `https://github.com/<owner>/<repository>` are allowed; other transports (`ext::`, `file://`, `git@...`) and private repositories are not supported. `node setup.js add <url>[@tag]`:
1. shows a warning that the module runs third-party code and asks for confirmation;
2. clones into a temporary folder (without `@tag` it takes the latest tag by our semver parser from `git ls-remote --tags`, or HEAD if there are no tags) and reads `module.json`;
3. checks the name against `^[a-z][a-z0-9-]*$`, that the name is not taken (including `auth` and `admin`), the core version, the dependencies and the availability of the required database;
4. moves it to `modules/<name>/`, removing `.git` from the clone (there must be no nested repository; for `update` the needed SHA is taken from `modules.lock`);
5. installs the npm packages from `module.json` into `modules/<name>/node_modules` with `npm install --ignore-scripts` (with `cwd` in the module folder);
6. applies the module's migrations;
7. writes to `modules.lock` the url, tag, commit SHA, version and the pinned versions of the npm packages; records the module in the `modules` table in SQLite;
8. after a restart the server picks the module up by itself.

If steps 4–7 fail, `add` rolls back what was done: deletes the moved folder and the `modules.lock` entry (tables already created by migrations remain and are listed in the error message).

The other commands: `install` (on a clean clone first installs the root dependencies if `pg` is in `dependencies` of the root `package.json` (there is no `.env` on a clean clone), then all modules from `modules.lock`, and fills the `modules` table), `list`, `update` (with a compatibility check), `remove`, `backup`, `lang` (language packs, see below), `passwd`; `install` also restores the language packs from `langs.lock` and the themes from `themes.lock`. By default `remove` leaves the module's tables and data (including `data/files/`) and deletes them only on a separate explicit confirmation. We do not install modules through the web admin (downloading and running third-party code from a browser is unsafe); the admin only enables/disables and shows status. The one exception is language packs, which are plain data (see "Language packs").

### The files module

Upload, download, list, delete. Files on disk in `data/files/` under a generated id, the original name only in metadata (name, size, owner, permissions) in SQLite. No dependencies, but multipart parsing is complex: boundaries across chunks, nested headers, `filename*=`, streaming to disk, limits (via the route's `bodyLimit`), cleanup on disconnect. This is a separate task with tests; one file per request is a possible start. Reading the contents of formats (PDF, Excel, etc.) is done by separate modules on top of `files`, one per format.

## Template engine and indexing

- Server-side HTML templates in the core, no dependencies. Templates are in `views/`.
- The page is served ready-made; dynamics via JS and API where needed. Template cache in production.
- **Private sections** (login, account, admin) are marked with the `private`/`noindex` flags: the core adds the `X-Robots-Tag: noindex` header. Such sections are **not** added to `Disallow` in `robots.txt`: a robot will not open a private page and will not see the header. `Disallow` in `robots.txt` is only for service paths that should not even be crawled (for example `/api/`).

## Specifications for start

**Template syntax** (a mini-specification, refined in tests):
- `{{name}}`, `{{user.name}}`: output with escaping (always `& < > " '`); values that make up the whole `href` and `src` attribute are additionally checked against a whitelist of schemes (`http`, `https`, `mailto`, relative). Substitutions inside `<script>`, `<style>` and `on*=` attributes are forbidden, except `{{json}}`.
- `{{{raw}}}`: raw output, use only for trusted HTML.
- `{{json data}}`: JSON safe for `<script>` (escaping `<`, `>`, `&`, U+2028/2029). This is the only exception to the ban on substitutions in `<script>`.
- `{{#if cond}}...{{else}}...{{/if}}`, `{{#unless cond}}...{{/unless}}`: a condition on the truthiness of a value, no expressions and no comparisons; roles and the like are passed as boolean flags in the context (`isAdmin`).
- `{{#each items}}...{{else}}...{{/each}}`: a loop; `else` for an empty list; inside `this`, `@index`, `@first`, `@last`, `@root` (the outer context); nested loops are allowed.
- `{{> partial}}`: inserts `views/partials/partial.html` with the current context.
- `{{layout 'name'}}` at the start of a page and `{{@content}}` in `views/layouts/name.html`: puts the page into the layout.
- `{{head}}` in the layout's `<head>`: the core inserts `hreflang`, `canonical` and `title`/`description` from the context here.
- `{{t 'menu.home'}}`, `{{t 'hello' name=user.name}}`: translation by key with parameters. If the key is missing in the needed language, `DEFAULT_LANG` is used; if it is missing there too, the key itself is output and a warning is written to the log.
- Expressions are not evaluated, there is no access to prototypes (`__proto__`, `constructor`).

**Parsing the language prefix of the path** (with several languages in `LANGS`; first the router determines by the path whether there is a route with `lang: false` or a service path):

| Path | Result |
|---|---|
| `/en/about` | language `en`, the router sees `/about` |
| `/en`, `/en/` | canonical form without a trailing slash `/en`; `/en/` redirects 301 to `/en` |
| `/about` (a public page without a prefix) | GET: 301 redirect to `/<DEFAULT_LANG>/about`; non-GET: 404 |
| `/xx/about` (unknown prefix) | 404 |
| `/en/about/` | 301 redirect to `/en/about` (308 for non-GET) |
| `/health`, `/robots.txt`, `/sitemap.xml`, `/sitemap-*.xml`, `/favicon.ico`, static files, `/api/*` | no prefix, no redirect |
| `/ru/admin`, `/ru/login` (routes with `lang: false`) | GET: 301 redirect to `/admin`, `/login`; non-GET: 404 |
| `/admin`, `/login` | no prefix; language from the `lang` cookie (set by the language switcher), otherwise `DEFAULT_LANG` |
| `/` | 302 redirect to `/<DEFAULT_LANG>`; there is no language selection page |

If `LANGS` has one language, there is no prefix at all and all the rules above are off.

## Multilingual support (i18n, in the core)

Almost all projects are multilingual, so i18n lives in the core.

- Config: `LANGS=en,lt,ru`, `DEFAULT_LANG=en`, `SITE_URL=https://example.com` (needed for absolute addresses in `canonical`, `hreflang`, `sitemap.xml`, `robots.txt` and for the CSRF check).
- The language is taken from the first part of the path, see the table above. Routes are not duplicated.
- Dictionaries in `i18n/<language>.json`, flat keys like `menu.home`. Modules bring their own dictionaries in `modules/<name>/i18n/`; a module's keys must start with its name (`files.upload`), otherwise they will collide with others.
- The `lang` variable in templates is for the language switcher; the switcher sets the `lang` cookie.
- A page declares in which languages it exists; `hreflang` (with `x-default`) is output only for them, so there are no links to 404.
- `sitemap.xml` is generated from routes with the `public` flag and providers from `addSitemapProvider`: alternative languages via `xhtml:link` inside the entry; if there are more than 50,000 URLs or the file is larger than 50 MB, an index `sitemap.xml` with a list of files is made.
- There is no automatic redirect by browser language. The redirects of `/` and `/about` without a prefix are permanent (301) or short (302) and lead to one address; this does not bother robots.
- For SEO each language has its own address; everything is translated, including `title` and `description`.

### Themes (core/themes.js)

The look is a theme: `themes/<name>/` with `theme.json` (name = folder, title, version, `kind` site/admin, optional `styles` per area), `views/` and `public/` (served only at `/themes/<name>/`). Never code. Two slots (`theme.site`, `theme.admin` in `settings`), selected in the admin (`/admin/themes`), applied at once; the route option `area: 'admin'` marks admin pages. View lookup: active theme, project `views/`, modules, then the `default` theme (always present, the fallback for a missing choice). Stylesheets declared in `theme.json` are added to `{{head}}` by the core (the template engine forbids substitutions in `<link href>`). Installing themes from GitHub: see "Themes from GitHub". Per-user theme choice (a profile page) is a later step; pages with editable content come as a `pages` module.

Colour modes: `theme.json` may declare `"modes": ["light", "dark"]`; with both, the core sets `data-mode` on `<html>` from the visitor's cookie `mode` (light, dark, auto) and gives the template `hasModes`/`modes`/`modeNext`; the switcher is the partial `mode-switch` posting to the core route `POST /mode`. The visitor picks the mode, the admin picks the theme. There is no separate dark theme.

### Notifications (core/flash.js)

System messages are toasts shown over the page (bottom right in the stock theme), never in the page flow. API: `res.flash(type, key, params)` (signed one-time `flash` cookie, for a redirect; text from the dictionary key), `data.toasts` and the older `message`/`messageOk`/`messageBad` context values of `app.render` (converted by the core). Types: ok, error, info. Themes render them with `{{> toasts}}` in their layouts. Validation errors of a form stay in the form.

### Language packs (core/langs.js)

The template and its modules ship English only. Other interface languages are **language packs**: data, never code. A pack is `pack.json` (`code`, `title`, `version`, optional `core` range) and a flat `messages.json` for the core and all modules. Limits: 2 MB per file, 20,000 keys, 2,000 characters per value, no control characters, no markup (`<` followed by a letter, `/`, `!` or `?`), code of 2-3 Latin letters (`en` built in, `api` reserved). The validator rebuilds the pack from known fields; only these two files are ever read from a downloaded repository.
- Active languages = `LANGS` from `.env` + the codes found in `data/langs/` (`config.js` reads them synchronously at start). Applied after a restart. `i18n.js` loads `data/langs/<code>/messages.json` after the module dictionaries; a broken pack is skipped with a log line.
- Sources: `packs/<code>/` shipped with the template (`ru`, `lt`), or `https://github.com/<owner>/<repository>[@tag]` through the hardened git helper (same address rules as `add`). Installed atomically (a temporary folder, then rename; a failed install keeps the old pack). `langs.lock` is written on install and remove; `setup.js install` restores missing packs (GitHub ones at the locked commit).
- Interfaces: `node setup.js lang list | install <code or address> | remove <code>`; the wizard installs shipped packs for the languages in `LANGS`; the admin page `/admin/languages` (install shipped / from GitHub, remove; one installation at a time; failures are shown once as a flash reason, the URL carries only a code) and the `POST /admin/lang` switcher (a `lang` cookie) for the admin pages.
 without reserved Windows names, depth <= 6, no case-only duplicates, <= 300 files, 2 MB per file, 10 MB in total. CSS: no external `@import`, `expression(`, `javascript:`; SVG: no `<script`, `on*=`, `foreignObject`, `javascript:` (rejected, never sanitised).
- Remove: only themes recorded in `themes.lock`; refused for `default`, for a theme selected for the site or the admin, and for hand-made folders. `app.themes.rescan()` runs after install and remove and also clears the view cache.
- Security note: a theme controls the HTML of the pages it overrides (the admin pages too, if it is the admin theme) and `html` fields of page templates are output raw. No code runs, but only install themes from trusted sources.

## Page templates and the pages module

- **Theme `pages` section:** `theme.json` may hold `"pages": {"templates": {"<key>": {"title": {"en": "..."}, "view": "pages/home", "fields": [{"name", "type", "label": {"en": "..."}}]}}}`. Validated in `core/themes.js` (`readPages`): key `^[a-z][a-z0-9-]{0,31}$`, `view` passes `isViewName` (exported by `core/views.js`), field name `^[a-z][a-z0-9_]{0,31}$`, unique, at most 50, types `text`, `textarea`, `html`, `url`; titles and labels are plain text of up to 100 characters. A broken section skips the theme with a logged reason. `themes.pageTemplates(theme)` returns the theme's templates first, then the default theme's for the missing keys. `html` fields are trusted admin HTML (output with `{{{ }}}`), documented risk.
- **Core hooks for modules:** `app.setHomeHandler(fn)` (the stock `/` route asks it first; true means answered), `app.addFallbackHandler(fn)` (GET/HEAD with no route and no static file; only prefixed paths, or all paths with one language; this replaces a top-level `/:slug` route, which would swallow single-segment static files such as `/favicon.ico` and turn unknown unprefixed paths into redirects), `app.routePaths()`, `app.adminLinks` (items `{href, key}`; `modules/admin` renders them in the admin nav after the built-in links).
- **Site menu hook:** `app.addMenuProvider(fn)`; `app.render` (area `site` only) puts the merged, validated list (max 12, title up to 60 plain characters, url relative or http(s), `current` computed) into the context as `menu`; provider errors are logged and skipped. The `pages` module adds columns `show_in_menu`, `menu_order` (0-999), `menu_title` (up to 60) and lists published, non-shadowed pages of the request language.
- **The `pages` module** (separate repository, requires `auth` and `admin`): table `pages` (slug, lang, title, description, template, fields JSON, published; unique slug+lang), pages at `/<lang>/<slug>`, the home page through the home hook, 404 for a missing language or an unpublished page (no silent fallback), admin at `/admin/pages` (preview, delete with a confirmation page, copy to another language), audit actions `pages.create/update/delete/publish/unpublish`, sitemap provider with alternates only for the published languages, slug rules (reserved words, language codes, first segments of registered routes).

## Authorization and admin (the `auth` and `admin` modules)

- Passwords and sessions: see "Security". `auth` creates the `users` and `roles` tables and registers `setUserLoader`.
- Roles: `user`, `admin`. The first admin is created at install time: `setup.js` calls the `setup` hook of the `auth` module.
- The admin panel is minimal: user list, blocking, deletion, role change, action log. Available only to `admin`.
- **Personal account** (in `auth`): any signed-in user has `/account` (no language prefix, noindex, site theme). It shows login, role, registration date and last sign-in; a change-password form (`POST /account/password`); and the list of active sessions (start and expiry, "This device" marked, no tokens) with "Sign out everywhere else" (`POST /account/sessions`). The site header shows the login as a link to it. Security notes: the current password is verified; after 5 wrong attempts per user within 15 minutes the form answers 429 with `Retry-After` (in memory; sign-in is not affected, since the global login limiter keys on a login name that this form does not have). The new password follows the registration rules and must differ from the old one. On success every other session of the user is closed, the current one gets a new token, the action is written to the audit log (`auth.password_change`, `auth.sessions_revoke`) and a toast is shown after the redirect. Out of scope: e-mail, 2FA, account deletion, avatars.
- Later, not in the first version: password recovery and e-mail confirmation (requires mail, hence a separate module), two-factor authentication.

## WebSocket (the `ws` module, not in the core)

- A separate repository, installed with the `add` command. Whether it is enabled is stored in the module list, like for the others.
- A dependency-free implementation, realistically 300+ lines: handshake via `crypto`, masking and frame fragmentation, the close frame, ping/pong on a timer, disconnects, size limit, backpressure.
- Attaches to `app.server` through the `upgrade` event. Takes the session via `app.getSession(req)`, anonymous users are not let in. During the handshake `Origin` is checked against `SITE_URL`/`Host`; a request without `Origin` is rejected. Sockets after `upgrade` are closed by the module itself in the `onShutdown` hook.
- Request timeouts (`requestTimeout`) do not drop a connection after `upgrade`; long-lived connections are controlled by the module itself via ping/pong.
- Interface for modules: receiving with `ws.on(...)`, sending with `ws.send(userId, ...)` and `ws.broadcast(...)`.

## Deployment

- First the GitHub template ("Use this template" or a clone with `.git` removed and a new `git init`, so that the template history is not carried over), then `node setup.js`.
- The `setup.js` wizard asks for: port, `SITE_URL`, languages and default language, `TRUST_PROXY`, the first admin (hidden password input), Postgres yes/no (and the connection string). It generates `SESSION_SECRET`, creates `.env`, applies migrations, creates the admin. For CI and Docker the same values can be passed by flags or environment variables (without a dialog). Running it again does not overwrite an existing `.env` and does not wipe data: it offers only what is missing.
- Packaging as an npm package (`npx create-...`): possibly later, when the base has settled.
- Running as a service: behind a reverse proxy (nginx or Caddy, TLS), `TRUST_PROXY`, a systemd unit or pm2; on Windows NSSM or Task Scheduler.
- **VPS installer** (`deploy/`, Debian/Ubuntu with systemd): `install.sh` (questions or `NBS_*` variables with `--yes`, `--dry-run`; Node 24 check, `setup.js`, system user, systemd unit with `HOST=127.0.0.1`, nginx site for one domain, certbot, modules, `/health` check; writes `.deploy` (gitignored) for the other two), `update.sh` (backup, `git pull --ff-only`, restart, rollback of the code if `/health` fails), `uninstall.sh` (service and nginx site; `--purge` for data). Rules: never touch other nginx sites (an existing config of the domain is replaced only on explicit consent and copied to `/root` first; `nginx -t` failure restores everything), no secrets in `.deploy`, the generated admin password is shown once. `.gitattributes` keeps `*.sh` as LF. Tested only by `bash -n` and `--dry-run` with fake commands; a real run on a clean VPS is still to be done.

## What to do first

1. `package.json` (with `engines`, `type`, version 0.1.0, scripts), `.env.example`, check `.gitignore`, `start.js` with the Node version check.
2. Core: server, router (with route options), static files, config, errors and logs, `/health`, graceful shutdown, middleware (the login check is a stub for now: no user loader means 401), router and static tests.
3. DB layer: asynchronous interface, SQLite adapter (WAL, write queue), migrations, `db.tx`; a core migration (`sessions`, `modules`, log, settings).
4. Module loader, manifests, our own semver parser (with tests), events, `shutdown` hooks.
5. A minimal `setup.js`: `.env`, `SESSION_SECRET`, core migrations.
6. Template engine and i18n (with tests): language prefix, `robots.txt`, `X-Robots-Tag`, `sitemap.xml`, `hreflang`, `canonical`.
7. Sessions, security (CSRF, login limit, scrypt, hooking up the real login check via `setUserLoader`), `auth` (with the `setup` hook for the first admin and the `passwd` command via `commands`), then `admin`.
8. The remaining `setup.js` commands: `add`, `install`, `list`, `remove`, `update`, `backup`.
9. After that: the Postgres adapter, then the modules `files`, `ws`, `scheduler`, a service on a VPS.
