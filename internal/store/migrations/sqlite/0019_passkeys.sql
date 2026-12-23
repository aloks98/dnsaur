-- +goose Up
ALTER TABLE users ADD COLUMN passkey_handle TEXT;
CREATE TABLE passkeys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rp_id TEXT NOT NULL,
  name TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  credential TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE auth_tokens ADD COLUMN passkey_id INTEGER REFERENCES passkeys(id) ON DELETE CASCADE;
CREATE INDEX auth_tokens_passkey ON auth_tokens(passkey_id);
