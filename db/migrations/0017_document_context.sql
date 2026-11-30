-- E1 (continued): full-document (essay) context.
-- Additive only: no existing column or row is modified or reinterpreted.

-- What the model was given for this proposal: 'unit' = the unit text only, 'document' = the parent document with
-- the unit marked (see docs/PROVENANCE.md, "Context sent to the model"). NULL = proposal created before this
-- column existed; those proposals were generated from the unit text only.
ALTER TABLE ai_proposals ADD COLUMN context_scope TEXT;

-- Document lookup for units imported with a document chunk mode (parent_doc_id/chunk_index already exist since 0001).
CREATE INDEX IF NOT EXISTS idx_data_items_doc ON data_items(project_id, dataset_id, parent_doc_id, chunk_index);
