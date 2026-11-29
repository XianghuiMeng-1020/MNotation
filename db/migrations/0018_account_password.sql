-- Per-account password (set by the account's first sign-in after this migration) and the time it was set.
-- Sessions carry password_set_at, so every session issued before an account has a password is no longer accepted.
-- Additive only: existing rows keep their values and get NULL in both new columns.
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN password_set_at TEXT;
