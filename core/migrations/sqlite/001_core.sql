-- Таблицы ядра. У sessions.user_id нет внешнего ключа на users: ядро ничего не знает о модуле auth.

-- Сессии. Хранится хэш токена, а не сам токен. Время в миллисекундах Unix.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions (user_id);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);

-- Модули и их состояние (включён ли, версия). Строки добавляет загрузчик модулей.
CREATE TABLE modules (
  name TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  version TEXT,
  updated_at INTEGER NOT NULL
);

-- Журнал действий (кто, что, над чем). details: JSON.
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

-- Настройки системы «ключ-значение».
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER NOT NULL
);
