-- +goose Up
-- Negative answers use the smaller of the SOA TTL and MINIMUM (RFC 2308 §5).
ALTER TABLE zones ADD COLUMN soa_ttl INTEGER NOT NULL DEFAULT 900;
