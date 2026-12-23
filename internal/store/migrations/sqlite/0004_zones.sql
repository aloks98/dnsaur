-- +goose Up
-- An authoritative zone answers missing names locally, preventing private queries
-- from reaching public resolvers.

CREATE TABLE zones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Apex, lowercase, no trailing dot: 'e412.in', '168.192.in-addr.arpa'.
  name TEXT NOT NULL UNIQUE,
  -- primary | secondary | stub | forwarder | internal
  type TEXT NOT NULL DEFAULT 'primary',
  enabled INTEGER NOT NULL DEFAULT 1,

  -- Store SOA fields on the zone to enforce one SOA per apex.
  soa_ns TEXT NOT NULL DEFAULT '',
  soa_mbox TEXT NOT NULL DEFAULT '',
  soa_serial INTEGER NOT NULL DEFAULT 1,
  soa_refresh INTEGER NOT NULL DEFAULT 900,
  soa_retry INTEGER NOT NULL DEFAULT 300,
  soa_expire INTEGER NOT NULL DEFAULT 604800,
  -- MINIMUM is the negative-cache TTL a resolver applies to the NXDOMAINs
  -- this zone hands out, not a floor on positive answers (RFC 2308).
  soa_minimum INTEGER NOT NULL DEFAULT 900,

  -- secondary/stub/forwarder only; unused and empty for primary/internal.
  primaries TEXT NOT NULL DEFAULT '',
  tsig_key_id INTEGER NOT NULL DEFAULT 0,
  -- Unix ms. A secondary past expires_at must stop answering rather than
  -- serve data it can no longer confirm.
  expires_at INTEGER NOT NULL DEFAULT 0,
  refreshed_at INTEGER NOT NULL DEFAULT 0,

  created_at INTEGER NOT NULL DEFAULT 0,
  modified_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE zone_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
  -- RELATIVE to the apex: '@' for the apex itself, 'bifrost', '*',
  -- '*.nexus'. Relative names are what make a zone portable — exporting it
  -- or renaming the apex touches one row instead of all of them.
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  ttl INTEGER NOT NULL DEFAULT 3600,
  -- Store only presentation-format record data, without the owner, TTL, class or
  -- type.
  rdata TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  comment TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_zone_records_lookup ON zone_records(zone_id, name, type);
