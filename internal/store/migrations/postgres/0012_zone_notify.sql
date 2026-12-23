-- +goose Up
-- Configure NOTIFY targets independently for each zone.
ALTER TABLE zones ADD COLUMN notify_to TEXT NOT NULL DEFAULT '';

-- Keep delivery and retry state per zone and target. One unreachable peer must not
-- delay delivery to others.
CREATE TABLE zone_notifies (
  id              BIGSERIAL PRIMARY KEY,
  zone_id         BIGINT  NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
  target          TEXT    NOT NULL,
  pending_serial  BIGINT  NOT NULL DEFAULT 0,
  notified_serial BIGINT  NOT NULL DEFAULT 0,
  notified_at     BIGINT  NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT  NOT NULL DEFAULT 0,
  last_error      TEXT    NOT NULL DEFAULT '',
  created_at      BIGINT  NOT NULL DEFAULT 0,
  UNIQUE(zone_id, target)
);
