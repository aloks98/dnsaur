-- +goose Up
-- Keep fetch and parse status separate from the last successful list refresh.
ALTER TABLE lists ADD COLUMN last_error TEXT NOT NULL DEFAULT '';
ALTER TABLE lists ADD COLUMN last_attempt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lists ADD COLUMN last_status TEXT NOT NULL DEFAULT 'pending';

-- Rows that already refreshed successfully under 0001/0002 never recorded an
-- attempt or a status; seed both from the refresh they did complete so they
-- don't read as "never attempted" after upgrading. Rows still at
-- last_refreshed 0 genuinely never ran, and keep the 'pending' default.
UPDATE lists SET last_attempt = last_refreshed, last_status = 'ok' WHERE last_refreshed > 0;

-- Backfill readable labels from the list URLs.
ALTER TABLE lists ADD COLUMN name TEXT NOT NULL DEFAULT '';
