-- E1 (continued): exposure tracking, re-annotation (ED-AL), legacy flag, deletion tombstones.
-- Additive only: no existing column or row is modified or reinterpreted.

-- NULL = project created before provenance tracking (0015). Such projects keep their historical data,
-- but their H1 / "accepted" semantics are not asserted (see docs/PROVENANCE.md, "legacy projects").
ALTER TABLE projects ADD COLUMN provenance_schema INTEGER;

-- First moment a participant was shown ANY AI proposal in a project. Used to state, per unit, whether
-- H1 was submitted before the participant's first AI exposure (session-wide independence).
CREATE TABLE IF NOT EXISTS ai_exposures (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  first_exposed_at TEXT NOT NULL,
  first_item_id TEXT,
  PRIMARY KEY (project_id, user_id)
);

-- ED-AL selections (one row per scored candidate per run)
CREATE TABLE IF NOT EXISTS al_selections (
  run_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  entropy REAL NOT NULL,                -- normalised Shannon entropy of the sampled labels (0..1)
  sampled_labels_json TEXT NOT NULL,    -- the sampled labels that produced the entropy
  entropy_rank INTEGER NOT NULL,
  in_top_h INTEGER NOT NULL DEFAULT 0,
  selected INTEGER NOT NULL DEFAULT 0,
  selection_rank INTEGER,               -- order chosen by k-center greedy (1 = seed)
  PRIMARY KEY (run_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_al_selections_project ON al_selections(project_id, run_id, selected);

-- Re-annotation labels. Separate from H1 / A / H2: they never alter them.
CREATE TABLE IF NOT EXISTS reannotations (
  reannotation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('first_annotation','revisit')),   -- revisit = participant had an H1 for the unit
  prior_h1_label TEXT,                                                 -- snapshot when kind='revisit'
  prior_h2_label TEXT,                                                 -- snapshot if an H2 existed
  codebook_version INTEGER,
  note TEXT,
  active_ms INTEGER,
  client_request_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, run_id, user_id, item_id)
);
CREATE TRIGGER IF NOT EXISTS reannotations_no_update BEFORE UPDATE ON reannotations
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: reannotations is immutable'); END;
CREATE TRIGGER IF NOT EXISTS reannotations_no_delete BEFORE DELETE ON reannotations
WHEN EXISTS (SELECT 1 FROM projects p WHERE p.project_id = OLD.project_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: reannotations is immutable'); END;

-- Content-free record that a project was deliberately erased (counts only; no text, labels or identities).
CREATE TABLE IF NOT EXISTS project_deletions (
  project_id TEXT PRIMARY KEY,
  deleted_by_user_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  provenance_schema INTEGER,
  h1_count INTEGER NOT NULL,
  proposal_count INTEGER NOT NULL,
  h2_count INTEGER NOT NULL,
  bulk_batch_count INTEGER NOT NULL,
  reannotation_count INTEGER NOT NULL
);

-- Participant-wide H1 freeze: once a participant has been shown any AI proposal, none of their existing
-- Phase-1 labels in that project can be changed or removed (new H1 rows for other units remain possible and are
-- flagged as "after first AI exposure" in exports).
CREATE TRIGGER IF NOT EXISTS h1_frozen_after_exposure_update BEFORE UPDATE ON manual_labels
WHEN OLD.phase='normal' AND EXISTS (SELECT 1 FROM ai_exposures e WHERE e.project_id=OLD.project_id AND e.user_id=OLD.user_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: H1 is frozen after the participant saw AI output'); END;
CREATE TRIGGER IF NOT EXISTS h1_frozen_after_exposure_delete BEFORE DELETE ON manual_labels
WHEN OLD.phase='normal'
 AND EXISTS (SELECT 1 FROM projects p WHERE p.project_id = OLD.project_id)
 AND EXISTS (SELECT 1 FROM ai_exposures e WHERE e.project_id=OLD.project_id AND e.user_id=OLD.user_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: H1 is frozen after the participant saw AI output'); END;
-- Exposure rows themselves are append-only evidence.
CREATE TRIGGER IF NOT EXISTS ai_exposures_no_update BEFORE UPDATE ON ai_exposures
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: ai_exposures is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ai_exposures_no_delete BEFORE DELETE ON ai_exposures
WHEN EXISTS (SELECT 1 FROM projects p WHERE p.project_id = OLD.project_id)
BEGIN SELECT RAISE(ABORT, 'PROVENANCE_VIOLATION: ai_exposures is append-only'); END;
