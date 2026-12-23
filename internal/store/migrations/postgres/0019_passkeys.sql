-- +goose Up
ALTER TABLE users ADD COLUMN passkey_handle TEXT;
CREATE TABLE passkeys (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rp_id TEXT NOT NULL,
  name TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  credential TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_used BIGINT NOT NULL DEFAULT 0
);
ALTER TABLE auth_tokens ADD COLUMN passkey_id BIGINT REFERENCES passkeys(id) ON DELETE CASCADE;
CREATE INDEX auth_tokens_passkey ON auth_tokens(passkey_id);
