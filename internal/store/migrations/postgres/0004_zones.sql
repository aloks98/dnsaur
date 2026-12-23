-- +goose Up
-- An authoritative zone answers missing names locally, preventing private queries
-- from reaching public resolvers.

CREATE TABLE zones (
  id BIGSERIAL PRIMARY KEY,
  -- Apex, lowercase, no trailing dot: 'e412.in', '168.192.in-addr.arpa'.
  name TEXT NOT NULL UNIQUE,
  -- primary | secondary | stub | forwarder | internal
  type TEXT NOT NULL DEFAULT 'primary',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,

  -- Store SOA fields on the zone to enforce one SOA per apex.
  soa_ns TEXT NOT NULL DEFAULT '',
  soa_mbox TEXT NOT NULL DEFAULT '',
  soa_serial BIGINT NOT NULL DEFAULT 1,
  soa_refresh BIGINT NOT NULL DEFAULT 900,
  soa_retry BIGINT NOT NULL DEFAULT 300,
  soa_expire BIGINT NOT NULL DEFAULT 604800,
  -- MINIMUM is the negative-cache TTL a resolver applies to the NXDOMAINs
  -- this zone hands out, not a floor on positive answers (RFC 2308).
  soa_minimum BIGINT NOT NULL DEFAULT 900,

  -- secondary/stub/forwarder only; unused and empty for primary/internal.
  primaries TEXT NOT NULL DEFAULT '',
  tsig_key_id BIGINT NOT NULL DEFAULT 0,
  -- Unix ms. A secondary past expires_at must stop answering rather than
  -- serve data it can no longer confirm.
  expires_at BIGINT NOT NULL DEFAULT 0,
  refreshed_at BIGINT NOT NULL DEFAULT 0,

  created_at BIGINT NOT NULL DEFAULT 0,
  modified_at BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE zone_records (
  id BIGSERIAL PRIMARY KEY,
  zone_id BIGINT NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
  -- RELATIVE to the apex: '@' for the apex itself, 'bifrost', '*',
  -- '*.nexus'. Relative names are what make a zone portable — exporting it
  -- or renaming the apex touches one row instead of all of them.
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  ttl BIGINT NOT NULL DEFAULT 3600,
  -- Store only presentation-format record data, without the owner, TTL, class or
  -- type.
  rdata TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  comment TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_zone_records_lookup ON zone_records(zone_id, name, type);
