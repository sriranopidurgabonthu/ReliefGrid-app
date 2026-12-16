"""SQLite connection and schema for ReliefGrid.

One module owns the file so accounts, sessions, audit rows and requests share it.
"""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path

DB_PATH = Path(os.getenv("RELIEFGRID_DB", "").strip() or (Path(__file__).parent / "reliefgrid.db"))

SCHEMA = """
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at TEXT, actor TEXT, action TEXT, details TEXT);
CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, at TEXT, camp_id TEXT, item TEXT, quantity INTEGER);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  org_id TEXT,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  phone TEXT,
  auth_id TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS pending_otps (
  identifier TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  phone TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT
);
"""


def _migrate(connection: sqlite3.Connection) -> None:
    """Add columns that older databases do not have yet."""
    columns = {row["name"] for row in connection.execute("PRAGMA table_info(users)")}
    if "phone" not in columns:
        connection.execute("ALTER TABLE users ADD COLUMN phone TEXT")
    if "auth_id" not in columns:
        connection.execute("ALTER TABLE users ADD COLUMN auth_id TEXT")
    connection.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_auth_id ON users(auth_id) WHERE auth_id IS NOT NULL")
    otp_columns = {row["name"] for row in connection.execute("PRAGMA table_info(pending_otps)")}
    if "sent_at" not in otp_columns:
        connection.execute("ALTER TABLE pending_otps ADD COLUMN sent_at TEXT")


def db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.executescript(SCHEMA)
    _migrate(connection)
    return connection
