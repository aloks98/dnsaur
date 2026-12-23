-- +goose Up
-- TSIG signing requires the original secret, so protect database backups
-- accordingly.
CREATE TABLE tsig_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- A domain name, canonical form (lowercase, trailing dot): it arrives as
  -- the owner name of the TSIG RR on a signed message, and that is how the
  -- provider looks it up.
  name TEXT NOT NULL UNIQUE,
  -- 'hmac-sha256.' etc -- miekg's own constants, trailing dot included.
  algorithm TEXT NOT NULL,
  -- base64, as it is written in every other DNS server's config, so a key can
  -- be pasted between them.
  secret TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);
