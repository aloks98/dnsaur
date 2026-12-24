-- +goose Up
ALTER TABLE auth_tokens ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
