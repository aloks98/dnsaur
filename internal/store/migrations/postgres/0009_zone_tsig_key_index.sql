-- +goose Up
-- Zero means no TSIG key, so the application enforces references. Index the lookup
-- used to guard key deletion.
CREATE INDEX idx_zones_tsig_key_id ON zones(tsig_key_id);
