# node-base-server

A stock Node server onto which different systems (modules) are layered. The core has no external dependencies: only built-in Node modules.

## What's inside

- Core: router, static files, config, sessions, logs, events, `/health`, CSRF protection, login attempt limiting, scrypt for passwords.
- Server-side HTML template engine with automatic escaping that depends on the insertion context (text, attribute, link, `<script>`).
- Multilingual support (i18n): language in the URL, dictionaries, `hreflang`, `canonical`, `robots.txt`, `sitemap.xml`; private sections get `noindex`.
- SQLite (built-in `node:sqlite`) is always enabled; Postgres is optional and runs in parallel (the `pg` package is installed only then).
- The `auth` (registration, login, roles) and `admin` (users, action log, module status) modules are included.
- Themes: the look of the site and of the admin panel is a theme (`themes/<name>/`: templates and styles, no code). The stock `default` theme works out of the box; the site and the admin each have their own selectable theme (admin page `/admin/themes`).
- Interface languages: English is built in; other languages are installed as language packs (data only) from the admin or with `node setup.js lang`, from the packs shipped in `packs/` (`ru`, `lt`) or from a GitHub repository.
- Other modules (`files`, `ws` for WebSocket, `scheduler` and so on) live in separate repositories and are installed with `node setup.js add <github-url>`. Modules can bring their own npm packages.

## Requirements

- Node 24 LTS (minimum 24). The built-in `node:sqlite` is available in 24 without a flag, but it has Stability 1: the API may change, so access goes through an adapter and the warning is suppressed in the entry files.
- `git` and `npm` (for installing modules and the `pg` package).

## Quick start

Create a repository from the template ("Use this template" on GitHub) or clone it and remove the template history (`git init` again), then:

```
node setup.js
npm start
```

The `setup.js` wizard asks for the port, the site URL (`SITE_URL`), languages, the number of proxies, whether Postgres is needed, and the first administrator's details (the password is entered with hidden input). It creates `.env`, generates the session secret, applies migrations and creates the admin. Running it again is safe: values that are already set are not overwritten.

Without a dialog (CI, Docker) the values come from flags and environment variables:

```
node setup.js --yes --site-url=https://example.com --langs=lt,en --default-lang=lt
ADMIN_LOGIN=admin ADMIN_PASSWORD=... node setup.js --yes
```

`ADMIN_PASSWORD` is read only from the environment and is not saved anywhere (it is not written to `.env`). `node setup.js --help` shows all flags.

Development: `npm run dev` (restarts when `.js` files change; editing JSON dictionaries and templates does not trigger a restart: in development templates are re-read from disk, while dictionaries need a manual restart). Tests: `npm test`.

## Deploying to a VPS

On a Debian or Ubuntu server with systemd, one command does the whole installation:

```bash
git clone https://github.com/<owner>/node-base-server.git /var/www/mysite
sudo bash /var/www/mysite/deploy/install.sh
```

It asks for the domain, languages, admin login and password (empty password: one is generated and shown once) and the modules to install. Then it checks or installs Node 24, runs `setup.js`, creates a system user and a systemd service (listening on 127.0.0.1 only), writes an nginx site for that one domain, gets a Let's Encrypt certificate and checks `/health`. Other sites on the server are never touched: if nginx already serves the domain, the script stops unless you allow replacing that configuration (a copy is kept in `/root`). Running it again is safe.

- `sudo bash deploy/update.sh [--modules]`: database backup, `git pull`, restart, health check; if the new version does not start, the code is rolled back.
- `sudo bash deploy/uninstall.sh [--purge]`: removes the service and the nginx site; data and the user stay unless `--purge`.
- No questions (scripts, CI): set `NBS_DOMAIN`, `NBS_LANGS`, `ADMIN_PASSWORD` and so on (see `deploy/install.sh --help`) and pass `--yes`. `--dry-run` prints what would change without changing anything.

## Settings (.env)

| Key | Purpose |
|---|---|
| `NODE_ENV` | `development` or `production` (in production templates are cached and `SESSION_SECRET` is required) |
| `PORT`, `HOST` | listening port and address; behind a proxy use `HOST=127.0.0.1` |
| `SITE_URL` | public URL: `canonical`, `hreflang`, `sitemap.xml`, CSRF check |
| `LANGS`, `DEFAULT_LANG` | languages and the default language; one language = no prefix in URLs |
| `SESSION_SECRET`, `SESSION_TTL` | the secret (created by `setup.js`) and the session lifetime in seconds |
| `COOKIE_SECURE` | `true` enables the `Secure` flag; empty: determined by `X-Forwarded-Proto` when `TRUST_PROXY` is set |
| `TRUST_PROXY` | number of trusted proxies (0 = `X-Forwarded-*` headers are ignored) |
| `PG_URL` | Postgres connection string; empty = SQLite only |
| `LOG_KEEP_DAYS`, `BACKUP_KEEP` | how many days to keep logs and how many SQLite backups to keep |

## setup.js commands

```
node setup.js add https://github.com/<owner>/<repository>[@tag]
node setup.js install        # on a clean clone: pg (if Postgres is chosen) and modules from modules.lock
node setup.js list
node setup.js update [name]
node setup.js remove <name> [--purge]
node setup.js backup
node setup.js lang list | install <code or GitHub address> | remove <code>   # language packs, see "Language packs"
node setup.js theme list | install <GitHub address> | remove <name>   # themes, see "Themes from GitHub"
node setup.js passwd <login>   # a command of the auth module, delegated to it
```

A module runs code with the server's privileges, so a confirmation is requested before installing and updating (or use the `--yes` flag). The module version is pinned in `modules.lock` (tag and commit SHA). Only `https://github.com/...` addresses are supported, not private repositories. npm package install scripts are not run (`--ignore-scripts`). Modules cannot be installed from a git address in the web admin; the one way to install code from the admin is a signed package (below).

`remove` keeps the module's tables and data; `--purge`, after a separate confirmation, deletes the `data/<name>` folder and the `<name>.*` settings, and only lists the tables (drop them manually after making a backup). The core, `auth` and `admin` are not updated by the `update` command: in project copies the core is updated manually (compare with the template).

### Signed packages (.nbspkg)

A module can also be shipped as one signed file, without git and without the network (private modules, per-client changes, offline servers). The vendor makes an Ed25519 key once and builds packages; a server installs only packages signed by a key listed in `trust.json`.

```
node setup.js pkg keygen acme --out acme.key                           # vendor, once; keep acme.key secret
node setup.js pkg build modules/reports --key acme.key --signer acme   # makes reports-1.2.0.nbspkg
node setup.js pkg trust add acme PUBLIC_KEY                            # on each server, with a key you got from the vendor
node setup.js pkg verify reports-1.2.0.nbspkg
node setup.js pkg install reports-1.2.0.nbspkg                         # install or upgrade (database backup first, rollback on failure)
```

The same can be done in the admin panel, **Updates**: upload the file, review what it is and who signed it, confirm. New code starts after a restart (a button appears when the server runs under systemd, as set up by `deploy/install.sh`). Keys can only be added on the server, never from the web. A package is checked before anything is written: signature, file list and SHA-256 of every file, safe paths, size limits, `module.json`. Installed packages are kept in `data/packages/` (the installed version and two older ones), so `install` can restore them on a clean clone and an older version can be put back with `--force`. A module package may use npm packages (they are installed from the registry on the target, which needs a network), but the template's own modules have none.

Notes: only one installation runs at a time (CLI and admin share a lock file in `data/`); `data/packages/` is not in git, so back it up together with `data/` if you rely on restoring packages on a clean clone; the restart button needs `SUPERVISED=1` in the service environment (set by `deploy/install.sh`; add it by hand to servers installed earlier); behind nginx a long install may need `proxy_read_timeout 300;`.

## Modules

Each module lives in `modules/<name>/`: `module.json` (name, version, core range, `db`, `requires`, `npm`, `entry`, optional `setup` and `commands`), `index.js` with `export default async function register(app)`, the `migrations/sqlite` and `migrations/pg` folders, `views/`, `i18n/`. A project's own module is added to `.gitignore` with the line `!modules/<name>/`.

If `register()` throws or a module's migration fails, the server skips that module and the modules that depend on it and keeps running. A core migration error stops the server. Enabling and disabling modules takes effect after a restart.

Subscriptions to `app.events` cannot be rolled back on failure: make them at the very end of `register()`.

### Routes

```js
app.router.get('/path/:id', handler, { private, roles, noindex, public, bodyLimit, lang, langs, loginLimit })
```

- `private`: login required, implies `noindex`. An unauthenticated GET redirects to `/login?next=…`, `/api/*` and non-GET requests get 401. If the `auth` module is not installed, all private routes respond 401 without a redirect. Private pages are served with `Cache-Control: no-store`.
- `roles: ['admin']`: implies `private`.
- `public`: the page is included in `sitemap.xml`.
- `lang: false`: no language prefix (login, admin); the language comes from the `lang` cookie, so such pages are served with `Vary: Cookie`.
- `loginLimit: true` (or the name of the body field with the login, for example `'email'`): a login or registration route. After checking the password, the login handler must call `req.loginSucceeded()`: without it the attempt stays counted as a failure. The default body field is `login`.
- `bodyLimit`: request body limit in bytes (file uploads).

A module has access to the following in `app`: `router`, `db` (`db.sqlite`, `db.pg` if connected), `events`, `config`, `log`, `t(lang, key, params)`, `render(req, res, view, data)`, `getSession(req)`, `getUser(req)`, `createSession`, `destroySession`, `destroyUserSessions`, `hashPassword`, `verifyPassword`, `setUserLoader`, `addSitemapProvider`, `audit`, `onShutdown`, `setModuleEnabled`.

## Security

- **Passwords:** asynchronous scrypt (N=2^17, r=8, p=1); a limited number of hashes are computed at once, the rest wait in a queue. Checking the password of a nonexistent user also computes scrypt against a dummy hash, so the response time does not reveal logins.
- **Sessions:** the token is in the `sid` cookie (`HttpOnly`, `SameSite=Lax`), only its hash is stored in the database; a new token is issued on login. Blocking, deleting and resetting the password close all of the user's sessions.
- **CSRF:** for `POST`, `PUT`, `PATCH`, `DELETE`, `Sec-Fetch-Site` is checked, then `Origin` (against `SITE_URL`, and in development also against `Host`), then `Referer`. Requests without `Origin` and `Referer` (including `curl`) are rejected: API clients outside the browser need a separate mechanism (tokens), which is done as a module.
- **Login limit:** by address (IPv6 is counted by /64 network) and by login. There is no account lockout, otherwise someone else's account could be locked out: instead there is a queue with a growing interval between attempts. A known cost of this scheme: an attacker with several addresses can keep one login's queue full, and the owner will occasionally get 429, but will not be locked out permanently. Counters are in memory and are reset on restart. Registrations also count toward the address limit.
- **Proxy:** `X-Forwarded-*` is honored only when `TRUST_PROXY>0`; the client address is taken as the Nth element from the right.
- **Administrator:** created only through `setup.js`; a lost password is reset with `node setup.js passwd <login>`.
- **Deliberately left as is:** `OPTIONS` on a private path responds with an `Allow` header; the session cookie has no `__Host-` prefix (in development the site is served over http); with open registration the "login is taken" response allows checking whether logins are taken, which the limit restrains.

### Personal account

Any signed-in user has `/account` (no language prefix, noindex, site theme). It shows login, role, registration date and last sign-in; a change-password form (`POST /account/password`); and the list of active sessions (start and expiry, "This device" marked, no tokens) with "Sign out everywhere else" (`POST /account/sessions`). The site header shows the login as a link to it.

Security notes: the current password is verified; after 5 wrong attempts per user within 15 minutes the form answers 429 with `Retry-After` (in memory; sign-in is not affected, since the global login limiter keys on a login name that this form does not have). The new password follows the registration rules and must differ from the old one. On success every other session of the user is closed, the current one gets a new token, the action is written to the audit log (`auth.password_change`, `auth.sessions_revoke`) and a toast is shown after the redirect. Out of scope: e-mail, 2FA, account deletion, avatars.

## Templates and language

Pages are rendered by `app.render(req, res, 'name', data)`; templates are in the project's `views/`, then in the modules' `views/`, layouts in `layouts/`, partials in `partials/`. Syntax: `{{x}}` (escaped), `{{{raw}}}`, `{{json x}}`, `{{#if}}`, `{{#unless}}`, `{{#each}}`, `{{> partial}}`, `{{layout 'base'}}`, `{{@content}}`, `{{head}}`, `{{t 'key' param=value}}`. Substitutions in `<script>`, `<style>`, `on*=`, `style=` and `srcdoc` are forbidden, except `{{json}}`; links (`href`, `src`) are checked against a whitelist of schemes. A literal `{{` in text cannot be written yet, and `tel:` in links is not allowed: both items are deferred.

The language is taken from the first part of the path (`/ru/about`). Rules: `/` redirects to `/<DEFAULT_LANG>`, a path without a prefix on a public page redirects to `/<DEFAULT_LANG>/…`, a trailing slash is removed by a redirect, an unknown prefix gives 404. Service paths (`/health`, `/robots.txt`, `/sitemap*.xml`, static files, `/api/*`) have no prefix. `robots.txt` and `sitemap.xml` are served by the core, the `public/robots.txt` file is ignored. A `POST` to a path that has only a route for another method gets 405, not 404.

Dictionaries: `i18n/<language>.json` and `modules/<name>/i18n/<language>.json` (flat keys; a module's keys start with its name). The template and its modules ship **English only**; other languages come as language packs. No translation: `DEFAULT_LANG` is used, then the key itself (a warning is logged once).

### Themes

A theme is a folder `themes/<name>/` with data and templates only (no server code runs from a theme):

```
themes/my-theme/
  theme.json      name (= folder), title, version, kind ("site", "admin" or both), optional styles, modes
  views/          layouts/base.html, layouts/admin.html, home.html, any page or partial of the core or a module
  public/         css, images; served at /themes/<name>/<file> (nothing else of the theme is public)
```

- **Two slots:** `site` and `admin`, chosen in the admin at `/admin/themes` (settings `theme.site`, `theme.admin`); the choice applies at once. Admin routes carry the route option `area: 'admin'`; all others are `site`.
- **Lookup order for a template:** the active theme, then the project's `views/`, then the modules' `views/`, then the `default` theme. So a theme can replace any page of any module by a file with the same name (`themes/my-theme/views/login.html`) and only needs the files it changes; everything else falls back. A missing or broken choice falls back to `default`.
- **Styles:** `theme.json` may list them (`"styles": {"site": ["site.css"], "admin": ["admin.css"]}`, the default). The core adds the `<link>` tags to `{{head}}`; layouts do not mention css.
- **The stock theme:** `themes/default` (colors are CSS variables at the top of `site.css`). To make your own: copy a theme folder, rename it in `theme.json`, change what you need.
- **Colour modes:** a theme that implements both a light and a dark look declares `"modes": ["light", "dark"]` in `theme.json`. The core then puts `data-mode="light|dark|auto"` on `<html>` (from the visitor's cookie `mode`, `auto` follows the system) and the context gets `hasModes`, `modes` and `modeNext` for the switcher: `{{> mode-switch}}` in the stock theme, a form that POSTs `mode` and `next` to the core route `/mode`. Style with `:root[data-mode="dark"]` (and `@media (prefers-color-scheme: dark)` for `auto`, see `themes/default/public/site.css`). A theme without `modes` has no switcher. The choice belongs to the visitor (anonymous too); the theme itself is chosen by the admin.
- **Themes from GitHub:** besides the stock theme, a theme can be installed from a public repository whose root is the theme folder (`theme.json`, `views/`, `public/`): `node setup.js theme install https://github.com/owner/repository[@tag]` or the form on `/admin/themes`. Without a tag the newest version tag is used (or the main branch). `node setup.js theme list` and `theme remove <name>` do the rest; `default` and a theme that is selected for the site or the admin cannot be removed. Installing over an existing theme of the same name (not `default`) is an update; a failed install leaves the old theme as it was. The commit is recorded in `themes.lock` (committed); `node setup.js install` restores missing themes from it. Installed themes are third-party, so `themes/*` is in `.gitignore` except `themes/default/`.
  - **Nothing is executed and nothing is copied wholesale.** The installed copy is rebuilt from checked content only: `theme.json` (re-written from known keys; an optional `"core": ">=0.1.0 <1.0.0"` range is checked), `views/**.html`, and `public/**` files of the types css, png, jpg, jpeg, gif, svg, webp, ico, woff, woff2, ttf, txt (no `.js`, no `.html` there). Everything else in the repository is ignored. Rules: regular files only (no symbolic or hard links); path segments `[A-Za-z0-9._-]`, no leading dot, no reserved Windows names, depth up to 6, no two paths that differ only by letter case; at most 300 files, 2 MB per file, 10 MB in total; views are UTF-8 and must compile with the template engine; CSS without an external `@import`, `expression(` or `javascript:`; SVG without `<script`, `on...=` attributes or `foreignObject` (rejected, not cleaned). A rejection is one line naming the file.
  - **Trust:** a theme controls the HTML of every page it overrides (including admin pages when it is the admin theme), and a page template field of type `html` is output unescaped. A theme cannot run code, but install themes only from sources you trust.
- The site name in the header is `SITE_NAME` (default: the host of `SITE_URL`).

### Editable pages (themes and the `pages` module)

A theme may declare page templates in `theme.json`: `"pages": {"templates": {"home": {"title": {"en": "Home page"}, "view": "pages/home", "fields": [{"name": "hero_title", "type": "text", "label": {"en": "Heading"}}]}}}`. A template key is `^[a-z][a-z0-9-]{0,31}$`, `view` is a view name, a field name is `^[a-z][a-z0-9_]{0,31}$`, the types are `text`, `textarea` (plain text), `html` (trusted admin-authored HTML, output with `{{{fields.name}}}`: only admins can edit pages, there is no sanitiser) and `url` (relative path, `http`, `https`, `mailto`). Up to 50 fields. The templates of the active theme come first, then those of the default theme for the keys it does not define (`themes.pageTemplates(theme)`), so a theme without the section inherits them. The stock theme has `home` and `page`.

Slug changes do not create redirects, and the core sets no Content-Security-Policy: `html` fields are trusted admin-only content.

Site menu: `app.addMenuProvider(fn)` where `fn(req)` returns (or resolves to) a list of `{title, url}`. `app.render` merges the lists of all providers into `menu` for templates of the site area (an empty list elsewhere): at most 12 items, `title` plain text up to 60 characters, `url` a relative path or an http(s) address, anything else is dropped; a provider that throws is logged and skipped. Each item gets `current` when its url is the request path or its language-prefixed form. The stock `base.html` shows it in the header (on narrow screens it moves to its own row, no JavaScript); the `pages` module supplies the items.

The `pages` module (a separate repository, installed with `node setup.js add`) stores pages in SQLite and edits them at `/admin/pages`; see its README. The core hooks it uses, open to any module: `app.setHomeHandler(fn)` (`fn(req, res)` returns true if it sent the home page, otherwise the stock one is shown), `app.addFallbackHandler(fn)` (asked for GET and HEAD requests that matched no route and no static file, only on prefixed paths, or on any path with one language; returns true if it answered; a top-level `/:slug` route is deliberately not used because it would also take files of `public/` and redirect unknown unprefixed paths), `app.routePaths()` and `app.adminLinks` (items `{href, key}` with a dictionary key; shown in the admin menu after the built-in links).

### Notifications (toasts)

System messages ("Done", "Saved", an error reason) are shown over the page, bottom right, and never in the page flow, so the layout does not jump. This is the standard for all modules (`core/flash.js`):

- `res.flash('ok' | 'error' | 'info', 'module.msg.key', {param: value})` before a redirect: a signed one-time cookie, translated by the next page (the text must be a dictionary key, nobody can make the site say something else).
- `app.render(req, res, view, {toasts: [{type, text}]})` for the page being rendered.
- The older `message` / `messageOk` / `messageBad` context values are turned into a toast by the core, so existing modules need no change; do not print them in the page flow.
- A theme shows them with `{{> toasts}}` in its layouts (the stock partial is used when a theme does not provide its own). Form validation errors stay next to the form.

### Language packs

A pack is data only: `pack.json` (`code`, `title`, `version`, optional `core` range) and `messages.json` (one flat `"key": "text"` dictionary for the core and all modules; module keys start with the module name). Nothing from a pack is executed. Limits: 2 MB per file, 20,000 keys, 2,000 characters per text, no control characters, no HTML (translations are plain text), the code is 2-3 Latin letters (`en` is built in, `api` is reserved).

- **Active languages** = `LANGS` from `.env` plus every installed pack. `DEFAULT_LANG` must be in `LANGS`. Changes apply after a restart (like module changes).
- **Where:** installed packs live in `data/langs/<code>/` (not committed); `packs/<code>/` holds the packs shipped with the template (`ru`, `lt`). `langs.lock` (committed) records what was installed and from where, so `node setup.js install` restores the languages on a clean clone (GitHub packs are fetched at the exact locked commit).
- **From the admin:** `/admin/languages` (admin role): install a shipped pack, install from `https://github.com/<owner>/<repository>[@tag]` (a public repository with `pack.json` and `messages.json` in its root; without a tag the newest version tag, or the main branch if there are none), remove a pack. The admin pages have a language switcher (a cookie). This is the one thing the web admin downloads: packs are plain data and are validated before they are written; modules, which are code, are still installed only with the command line.
- **From the command line:** `node setup.js lang list`, `lang install ru`, `lang install https://github.com/owner/repository@v1.0.0`, `lang remove ru`. The setup wizard installs a shipped pack for every language in `LANGS` that has one.
- **Making a pack:** copy `packs/ru`, set `code`/`title`, translate the values of `messages.json` (keep the keys and the `{param}` placeholders), push to a GitHub repository. Keys missing from a pack fall back to English.

## Database

- **SQLite** (`db.sqlite`) is always on: WAL, `busy_timeout`, `foreign_keys=ON`. One connection, all writes go through a queue. Inside `db.tx` use only the `tx` object.
- **Postgres** (`db.pg`) when `PG_URL` is set. The interface is the same (`run`, `get`, `all`, `exec`, `tx`), the SQL is dialect-specific: `?` for SQLite, `$1` for Postgres. `BIGINT` arrives as a string; `lastId` is taken from `RETURNING id`. Inside `db.tx`, a `db.*` call takes another connection and runs outside the transaction (in SQLite this is an error).
- Data of the two databases cannot be combined in one query, and there is no transfer between them: keep related data in one database.
- **Migrations:** files `001_name.sql` in `migrations/sqlite/` and `migrations/pg/`; applied at startup and on `add`/`update`. `PRAGMA foreign_keys` and `VACUUM` are not allowed inside; when rebuilding a table with foreign keys, start the file with `PRAGMA defer_foreign_keys = ON;`. There are no checksums: schema changes only as a new file.

## Backup

`backup` makes a consistent SQLite snapshot in `data/backup/<date-time>.sqlite` and keeps the latest `BACKUP_KEEP`. The files of the `files` module (`data/files/`) are not part of the snapshot and are copied separately. Postgres is not covered; use `pg_dump` manually.

## For the files module

File uploads go through the route's `bodyLimit` and `app.readBody`. Note: the server's `requestTimeout` is 30 s; for large files the module needs to raise it for its routes.

## Limitations

- SQLite is synchronous: heavy analytics is better kept in Postgres.
- The `0600` permissions on `.env` take effect on Linux and macOS; on Windows the file inherits the folder's permissions.
- In project copies the core is updated manually.

## Status

Steps 1–9 of the plan are done, without the `files`, `ws`, `scheduler` modules and without a description of running as a service on a VPS (they are outside the template or deferred). Details and specifications are in `CLAUDE.md`.
