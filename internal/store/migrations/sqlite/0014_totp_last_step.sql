-- +goose Up
-- Reject TOTP steps already used for a successful login, including codes still
-- within the acceptance window.
ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
