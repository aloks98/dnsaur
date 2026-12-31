-- +goose Up
-- Preserve the original block reason across rule or list changes.
ALTER TABLE query_log ADD COLUMN matched TEXT NOT NULL DEFAULT '';
