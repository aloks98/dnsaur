-- +goose Up
-- Store outbound transfer permissions and results separately from incoming refresh
-- state.
ALTER TABLE zones ADD COLUMN allow_transfer TEXT NOT NULL DEFAULT '';
ALTER TABLE zones ADD COLUMN last_xfr_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE zones ADD COLUMN last_xfr_peer TEXT NOT NULL DEFAULT '';
ALTER TABLE zones ADD COLUMN last_xfr_error TEXT NOT NULL DEFAULT '';
