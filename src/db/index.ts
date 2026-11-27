import { Database } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

// Each entry migrates the schema from version (index) to version (index + 1).
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    session_id TEXT,
    account TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle',
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    last_seq INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    last_total_cost REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX conversations_updated ON conversations (archived, updated_at DESC);

  CREATE TABLE events (
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (conversation_id, seq)
  ) WITHOUT ROWID;

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    tool_use_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    input TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    note TEXT
  );
  CREATE INDEX approvals_status ON approvals (status);

  CREATE TABLE usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    account TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE accounts (
    name TEXT PRIMARY KEY,
    quota_status TEXT NOT NULL DEFAULT 'unknown',
    rate_limit_type TEXT,
    resets_at INTEGER,
    utilization REAL,
    windows TEXT NOT NULL DEFAULT '{}',
    plan TEXT,
    credential_expires_at TEXT,
    updated_at TEXT
  );

  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL,
    transports TEXT,
    label TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE auth_sessions (
    id_hash TEXT PRIMARY KEY,
    passkey_id TEXT,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE enrollment_tokens (
    token_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at TEXT
  );

  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    subscription TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT,
    tool TEXT NOT NULL,
    input TEXT NOT NULL,
    decision TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE conversations ADD COLUMN effort TEXT;
  ALTER TABLE conversations ADD COLUMN thinking_display TEXT NOT NULL DEFAULT 'summarized';

  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    kind TEXT NOT NULL,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX uploads_conversation ON uploads (conversation_id);
  `,
  `
  ALTER TABLE conversations ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'default';
  ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat';
  ALTER TABLE conversations ADD COLUMN bot_id TEXT;
  ALTER TABLE conversations ADD COLUMN context TEXT;
  CREATE INDEX conversations_bot ON conversations (bot_id, kind, created_at DESC);

  CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    instructions TEXT NOT NULL,
    account TEXT NOT NULL,
    model TEXT NOT NULL,
    effort TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'auto',
    share_memory INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    thread_id TEXT NOT NULL,
    folder TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE routines (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    schedule TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL DEFAULT 'user',
    next_run_at TEXT,
    last_run_at TEXT,
    last_run_conversation_id TEXT,
    last_status TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX routines_due ON routines (enabled, next_run_at);

  CREATE TABLE bot_reports (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    level TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX bot_reports_bot ON bot_reports (bot_id, created_at DESC);
  `,
  `
  ALTER TABLE bots ADD COLUMN connectors TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE bots ADD COLUMN mcp_servers TEXT NOT NULL DEFAULT '[]';

  CREATE TABLE oauth_clients (
    provider TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_secret_enc TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE connections (
    connector TEXT PRIMARY KEY,
    account_label TEXT,
    scopes TEXT NOT NULL DEFAULT '[]',
    token_enc TEXT,
    status TEXT NOT NULL DEFAULT 'disconnected',
    error TEXT,
    enabled_in_chats INTEGER NOT NULL DEFAULT 1,
    confirm_sensitive INTEGER NOT NULL DEFAULT 1,
    connected_at TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE oauth_states (
    state TEXT PRIMARY KEY,
    connector TEXT NOT NULL,
    verifier TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE oauth_states ADD COLUMN kind TEXT NOT NULL DEFAULT 'connector';

  CREATE TABLE mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    transport TEXT NOT NULL,
    url TEXT,
    command TEXT,
    args TEXT NOT NULL DEFAULT '[]',
    auth TEXT NOT NULL DEFAULT 'none',
    headers_enc TEXT,
    env_enc TEXT,
    oauth_enc TEXT,
    enabled_in_chats INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'unknown',
    error TEXT,
    tools TEXT NOT NULL DEFAULT '[]',
    checked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE bots ADD COLUMN avatar TEXT;
  UPDATE bots SET avatar = id WHERE avatar IS NULL;
  `,
  `
  ALTER TABLE conversations ADD COLUMN cwd TEXT;
  ALTER TABLE bots ADD COLUMN cwd TEXT;
  `,
  `
  -- Per-chat tool selection. NULL follows each server's and connector's "enabled in chats" setting.
  ALTER TABLE conversations ADD COLUMN mcp_servers TEXT;
  ALTER TABLE conversations ADD COLUMN connectors TEXT;
  `,
];

export function migrate(db: Database): void {
  const row = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}

/** Opens the database, turns on WAL, and applies pending migrations. Use ":memory:" in tests. */
export function openDb(path: string): Database {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
    // Create the file as 0600 first. SQLite gives the -wal and -shm files the same mode.
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}
