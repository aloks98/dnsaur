-- +goose Up
-- Track failed transfer attempts without overwriting the last successful refresh
-- time.
ALTER TABLE zones ADD COLUMN last_error TEXT NOT NULL DEFAULT '';
ALTER TABLE zones ADD COLUMN last_attempt INTEGER NOT NULL DEFAULT 0;

-- A zone that has transferred successfully did make an attempt, whatever this
-- column was not there to record at the time. Seeding it from that success
-- keeps "never attempted" meaning only that — the same backfill, for the same
-- reason, as 0003 did for lists.
UPDATE zones SET last_attempt = refreshed_at WHERE refreshed_at > 0;
