-- +goose Up
-- Protect backups because TSIG signing requires the original secret.
CREATE TABLE tsig_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Match the TSIG owner name in lowercase with a trailing dot.
  name TEXT NOT NULL UNIQUE,
  -- 'hmac-sha256.' etc -- miekg's own constants, trailing dot included.
  algorithm TEXT NOT NULL,
  -- base64, as it is written in every other DNS server's config, so a key can
  -- be pasted between them.
  secret TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);
