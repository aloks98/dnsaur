-- +goose Up
ALTER TABLE users ADD COLUMN oidc_issuer TEXT;
ALTER TABLE users ADD COLUMN oidc_subject TEXT;
ALTER TABLE users ADD COLUMN oidc_role TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX users_oidc_identity ON users(oidc_issuer, oidc_subject);
