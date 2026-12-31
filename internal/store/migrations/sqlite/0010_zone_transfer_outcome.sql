-- +goose Up
-- Keep failed attempts separate from the last successful refresh.
ALTER TABLE zones ADD COLUMN last_error TEXT NOT NULL DEFAULT '';
ALTER TABLE zones ADD COLUMN last_attempt INTEGER NOT NULL DEFAULT 0;

-- Backfill attempts from successful transfers so only untouched zones show no
-- attempt.
UPDATE zones SET last_attempt = refreshed_at WHERE refreshed_at > 0;
