-- Core tables. sessions.user_id has no foreign key to users: the core knows nothing about the auth module.

-- Sessions. The token hash is stored, not the token itself. Time is in Unix milliseconds.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions (user_id);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);

-- Modules and their state (enabled or not, version). Rows are added by the module loader.
CREATE TABLE modules (
  name TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  version TEXT,
  updated_at INTEGER NOT NULL
);

-- Action log (who, what, on what). details: JSON.
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  target TEXT,
  details TEXT,
  ip TEXT
);
CREATE INDEX idx_audit_log_at ON audit_log (at);

-- System settings, key-value.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER NOT NULL
);
