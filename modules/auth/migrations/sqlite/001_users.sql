-- Roles and users. The login is stored in lower case (the application checks it, COLLATE NOCASE is a safety net).
CREATE TABLE roles (
  name TEXT PRIMARY KEY
);
INSERT INTO roles (name) VALUES ('user'), ('admin');

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  login TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' REFERENCES roles (name),
  blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);
CREATE INDEX idx_users_role ON users (role);
