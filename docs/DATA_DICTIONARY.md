# Provenance export data dictionary (`table=units`)

| column | description |
|---|---|
| participant_id | pseudonym `P_<12 hex>` (or e-mail only when `identify=1`) |
| item_id, item_order | unit id and its position in the project |
| source_id | the record's identifier in the uploaded file, so rows can be joined back to it: the configured id column, otherwise a column named `id` when every record has a distinct value; for essay modes, the id of the essay's record (combine with `unit_index_in_doc`). Blank when the file has no such column (it is never invented) and for data imported before this column existed |
| doc_id, unit_index_in_doc | essay / document modes only: the essay the unit belongs to and its 1-based position in that essay (blank otherwise). Group by `doc_id` and sort by `unit_index_in_doc` to rebuild each essay |
| unit_text | the unit text (only with `include_text=1`; otherwise empty) |
| h1_label, h1_submitted_at, h1_codebook_version | the participant's own label, when it was saved, coding-scheme version |
| h1_before_phase2_open | whether H1 was saved before the owner opened Phase 2 |
| h1_independence | `before_first_ai_exposure`, `no_ai_exposure_recorded`, `after_first_ai_exposure`, `unverified_legacy` (see PROVENANCE.md) |
| first_ai_exposure_at | time of this participant's first recorded AI exposure |
| legacy_project | true for projects created before provenance tracking |
| context_scope | what the model received for the proposal the H2 decision is bound to: `document` (essay with the unit marked) or `unit` (unit text only; also reported for proposals generated before this field existed). Blank when there is no H2 decision. The `table=proposals` export has the same column for every proposal |
| proposal_id, prompt_condition, provider, is_demo, model, proposal_created_at, ai_label | the exact AI proposal the decision was bound to; `is_demo` = produced by the deterministic mock (not evidence of model performance) |
| h2_status | `submitted` (an H2 decision exists) or `missing` |
| h2_label, h2_submitted_at | the final label and its time |
| interaction_type | `accept`, `override`, `bulk_accept` (blank for undecided) |
| bulk_batch_id | id of the Accept All batch, if any |
| active_ms | time the unit was visible while the tab was visible; blank when not measured (never for Accept All) |
| human_explanation, human_confidence | optional free text and 1–5 self-rating, if collected |
| transition_code, transition_category | 1–5 and its name, only for complete triples |
| complete, incomplete_reason | whether H1, A and H2 are all present, and what is missing |

AI self-reported confidence is not exported as a model-performance measure; the system never fabricates confidence (mock proposals carry none).
