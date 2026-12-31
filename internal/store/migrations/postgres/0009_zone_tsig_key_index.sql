-- +goose Up
-- Zero denotes unsigned zones. Index key references for deletion checks.
CREATE INDEX idx_zones_tsig_key_id ON zones(tsig_key_id);
