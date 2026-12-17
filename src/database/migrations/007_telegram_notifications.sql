CREATE TABLE telegram_sources (
  id INTEGER PRIMARY KEY,
  source_key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL
);

CREATE TABLE telegram_invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  token_hash TEXT UNIQUE,
  source_ids TEXT NOT NULL DEFAULT '[]',
  canceled INTEGER NOT NULL DEFAULT 0,
  redeemed_by INTEGER,
  redemption_id TEXT
);

CREATE TABLE telegram_chats (
  chat_id INTEGER PRIMARY KEY,
  display_name TEXT NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 0,
  send_after INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE telegram_subscriptions (
  chat_id INTEGER NOT NULL REFERENCES telegram_chats(chat_id),
  source_id INTEGER NOT NULL REFERENCES telegram_sources(id),
  granted INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,
  topic_id INTEGER CHECK (topic_id > 0),
  topic_state TEXT CHECK (topic_state IN ('creating', 'uncertain', 'disabled')),
  PRIMARY KEY (chat_id, source_id)
);

CREATE INDEX telegram_subscriptions_delivery ON telegram_subscriptions (source_id, chat_id)
  WHERE granted = 1 AND enabled = 1;

CREATE TABLE telegram_callbacks (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

ALTER TABLE notification_jobs ADD COLUMN telegram_dedupe_key TEXT;
CREATE UNIQUE INDEX telegram_workflow_delivery ON notification_jobs (telegram_dedupe_key)
  WHERE telegram_dedupe_key IS NOT NULL;
