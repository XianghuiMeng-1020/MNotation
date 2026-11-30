-- Account activation. Additive only.
-- `demo = 1` marks an account created on the reviewer-demonstration pathway. It can never call a paid language-model provider.
-- Activation and password-reset codes are stored only as SHA-256 hashes, bound to one account, and are single-use.
ALTER TABLE users ADD COLUMN demo INTEGER NOT NULL DEFAULT 0;

CREATE TABLE account_activations (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('activate', 'reset')),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_account_activations_user ON account_activations(user_id);
