-- +goose Up
-- Keep the original match so later rule or list changes cannot alter the explanation
-- for a blocked query.
ALTER TABLE query_log ADD COLUMN matched TEXT NOT NULL DEFAULT '';
