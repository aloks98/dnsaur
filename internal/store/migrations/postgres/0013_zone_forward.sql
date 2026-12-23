-- +goose Up
-- A forwarder owns its suffix even when all configured upstreams fail.
ALTER TABLE zones ADD COLUMN forward_to TEXT NOT NULL DEFAULT '';
