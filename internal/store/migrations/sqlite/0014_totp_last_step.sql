-- +goose Up
-- Reject reuse of a TOTP step even within its acceptance window.
ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
