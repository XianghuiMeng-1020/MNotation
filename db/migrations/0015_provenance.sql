-- E1: provenance-preserving Phase 2 (H1 / A / H2)
--
-- H1  = manual_labels (phase='normal'), one row per (project,user,item). Unchanged table.
-- A   = ai_proposals  (append-only; every generation is a new row, never overwritten).
-- H2  = h2_decisions  (one immutable row per (project,user,item); snapshots H1 and A at decision time).
--
-- Invariants are enforced in the database (triggers), not only in application code.

CREATE TABLE IF NOT EXISTS ai_proposals (
  proposal_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  prompt_condition TEXT NOT NULL,            -- prompt1 | prompt2 | custom
  prompt_version INTEGER,
  prompt_sha256 TEXT,                        -- hash of the exact prompt text used (reproducibility)
  provider TEXT NOT NULL,                    -- e.g. mock-deterministic | qwen | openai | custom
  model TEXT,
  status TEXT NOT NULL CHECK (status IN ('valid','invalid_output')),
  proposed_label TEXT,                       -- NULL when status='invalid_output'
  explanation TEXT,                          -- model-generated free text, optional
  self_reported_confidence REAL,             -- model SELF-REPORT (not calibrated); NULL when absent
  raw_response TEXT,
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK ((status='valid' AND proposed_label IS NOT NULL) OR status='invalid_output')
);
CREATE INDEX IF NOT EXISTS idx_ai_proposals_item ON ai_proposals(project_id, item_id, prompt_condition, created_at);

CREATE TABLE IF NOT EXISTS bulk_accept_batches (
  batch_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  prompt_condition TEXT NOT NULL,
  item_count INTEGER NOT NULL,
  item_ids_json TEXT NOT NULL,
  proposal_ids_json TEXT NOT NULL,
  client_request_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, user_id, client_request_id)
);

CREATE TABLE IF NOT EXISTS h2_decisions (
  decision_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES ai_proposals(proposal_id),
  prompt_condition TEXT NOT NULL,
  h1_label TEXT NOT NULL,                    -- snapshot of the participant's H1 at decision time
  proposed_label TEXT NOT NULL,              -- snapshot of the AI proposal
  final_label TEXT NOT NULL,                 -- H2
  interaction_type TEXT NOT NULL CHECK (interaction_type IN ('accept','override','bulk_accept')),
  bulk_batch_id TEXT REFERENCES bulk_accept_batches(batch_id),
  active_ms INTEGER,                         -- client-reported visible-and-active time on the unit; NULL = not measured
  human_explanation TEXT,                    -- optional
  human_confidence INTEGER CHECK (human_confidence IS NULL OR human_confidence BETWEEN 1 AND 5),
  client_request_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, user_id, item_id),
  CHECK (interaction_type='bulk_accept' OR bulk_batch_id IS NULL),
  CHECK (interaction_type<>'bulk_accept' OR bulk_batch_id IS NOT NULL),
  CHECK (interaction_type<>'accept' OR final_label=proposed_label),
  CHECK (interaction_type<>'bulk_accept' OR final_label=proposed_label),
  CHECK (interaction_type<>'override' OR final_label<>proposed_label)
);
CREATE INDEX IF NOT EXISTS idx_h2_project ON h2_decisions(project_id, user_id);
CREATE INDEX IF NOT EXISTS idx_h2_batch ON h2_decisions(bulk_batch_id);

-- Append-only proposals
CREATE TRIGGER IF NOT EXISTS ai_proposals_no_update BEFORE UPDATE ON ai_proposals
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: ai_proposals is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_proposals_no_delete BEFORE DELETE ON ai_proposals
WHEN EXISTS (SELECT 1 FROM projects p WHERE p.project_id = OLD.project_id)
 AND EXISTS (SELECT 1 FROM h2_decisions d WHERE d.proposal_id = OLD.proposal_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: proposal is referenced by an H2 decision'); END;

-- Immutable H2 decisions
CREATE TRIGGER IF NOT EXISTS h2_no_update BEFORE UPDATE ON h2_decisions
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: h2_decisions is immutable'); END;
-- (Deleting a whole project removes the project row first, which lifts this guard for its children.)
CREATE TRIGGER IF NOT EXISTS h2_no_delete BEFORE DELETE ON h2_decisions
WHEN EXISTS (SELECT 1 FROM projects p WHERE p.project_id = OLD.project_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: h2_decisions is immutable'); END;

-- H1 cannot change or disappear once an H2 decision (or any Phase 2 snapshot) exists for the same unit.
CREATE TRIGGER IF NOT EXISTS h1_frozen_update BEFORE UPDATE ON manual_labels
WHEN EXISTS (SELECT 1 FROM h2_decisions d WHERE d.project_id=OLD.project_id AND d.user_id=OLD.user_id AND d.item_id=OLD.item_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: H1 is frozen after H2'); END;
CREATE TRIGGER IF NOT EXISTS h1_frozen_delete BEFORE DELETE ON manual_labels
WHEN EXISTS (SELECT 1 FROM projects p WHERE p.project_id = OLD.project_id)
 AND EXISTS (SELECT 1 FROM h2_decisions d WHERE d.project_id=OLD.project_id AND d.user_id=OLD.user_id AND d.item_id=OLD.item_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: H1 is frozen after H2'); END;
