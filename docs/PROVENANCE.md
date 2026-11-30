# Provenance model (H1 → A → H2)

MNotation records a two-phase workflow and keeps the three quantities separate. It records **what happened**; it does not interpret why.

| Symbol | Meaning | Table | Mutability |
|---|---|---|---|
| **H1** | the participant's own label, given before they saw any AI output | `manual_labels` (phase `normal`) | frozen by DB trigger once the participant has an H2 decision or a recorded AI exposure |
| **A** | an AI proposal for a unit under a prompt condition (`prompt1`, `prompt2`, `custom`) | `ai_proposals` | append-only; one row per generation; `valid` or `invalid_output`; an invalid output is stored but never shown |
| **H2** | the participant's final label after seeing A | `h2_decisions` | immutable; one per (project, participant, unit); stores snapshots of H1 and A |

Related tables: `bulk_accept_batches` (one row per Accept All, with the exact item/proposal ids), `ai_exposures` (first AI exposure per participant),
`reannotations` (ED-AL round, separate from H1/A/H2), `project_deletions` (counts-only tombstones).

## Exact attribution
A decision is bound to the **submitted `proposal_id`**, never to "the latest proposal". Regenerating a suggestion creates a new row; a decision made on the earlier one still points to the earlier one.
Accept All sends the exact list `{item_id, proposal_id}` that the participant sees; the server rejects the whole batch (HTTP 409, nothing written) if any entry is stale, duplicated, not the caller's, already decided, or if the count differs.
Retrying the same request (same `client_request_id` and payload) is idempotent; the same id with a different payload is `idempotency_conflict`.

## What the model saw (`context_scope`)
For units imported with an essay / document mode, the Phase 2 setting `llm_context_scope` decides what is sent to the model:
`document` (default) sends the essay with the unit marked `[[TARGET]] … [[/TARGET]]` (whole units around the unit, at most 8 000 characters,
cuts marked `[…]`) followed by the unit text, and the system prompt tells the model to code only the marked unit; `unit` sends only the unit text.
Each proposal stores the scope it was generated with in `ai_proposals.context_scope` (`document`, `unit`; NULL = generated before this column existed, i.e. unit text only, and exported as `unit`).
The document scope is part of `prompt_sha256`; unit-scope hashes are computed exactly as before, so existing hashes stay valid.
Re-annotation (ED-AL) model calls follow the same setting. Non-document units are always sent as unit text.

## Interaction types (recorded, never inferred)
`accept` (single Accept), `override` (single Change), `bulk_accept` (Accept All). `H2 = A` does **not** mean Accept All, and `active_ms = 0` does not mean bulk acceptance;
interaction type is stored at decision time. **Historical records are never assigned an interaction type retroactively.**
`active_ms` is the time the unit card was visible in a visible tab (a proxy for review time); it is not recorded for Accept All.

## Five transition categories (complete triples only)
1. `initial_agreement_retained` — H1 = A, H2 = A
2. `alignment_after_disagreement` — H1 ≠ A, H2 = A
3. `initial_human_label_retained` — H1 ≠ A, H2 = H1
4. `alternative_label_selected` — H1 ≠ A, H2 is a third label
5. `departure_after_agreement` — H1 = A, H2 ≠ H1

Incomplete triples are never classified (`incomplete_reason` says which part is missing). Labels are compared as exact strings.
Cohen's κ (H1 vs A, H2 vs A) is `null` when mathematically undefined (no pairs, or chance agreement = 1). **κ between a human and an AI is agreement, not human inter-rater reliability.**
The independent Python implementation `scripts/reconstruct_provenance.py` recomputes all of this from an export or from the raw database.

## Independence of H1 (`h1_independence`)
| value | meaning |
|---|---|
| `before_first_ai_exposure` | H1 was saved before this participant's first recorded AI exposure |
| `no_ai_exposure_recorded` | the participant has no AI exposure (e.g. never opened Phase 2) |
| `after_first_ai_exposure` | H1 was written/changed after the participant had seen AI output |
| `unverified_legacy` | the project predates provenance tracking (`projects.provenance_schema IS NULL`) and the unit has a legacy LLM record: independence cannot be verified |

The guarantee is **session-wide**, not only per unit: after a participant's first AI exposure, their H1 labels are frozen by a database trigger.
`h1_before_phase2_open` additionally states whether H1 preceded the moment the owner opened Phase 2.

## Legacy projects and historical workshop records
Migrations 0015–0019 only **add** tables, triggers, an index and nullable columns (0019 adds `users.demo`, default 0, and the activation-code table). They do not rewrite existing rows.
Existing data (including the historical Hong Kong and Beijing workshop records) is untouched; `scripts/migration-safety.mjs` applies the migrations to a fixture of the real v1.0 schema and checks row hashes before and after, including that legacy units are not turned into document units and that a legacy account cannot be claimed by its e-mail address alone.
Legacy projects export with `legacy_project = true` and `h1_independence = unverified_legacy`; `table=legacy` exports the pre-existing LLM labels separately and labels them as legacy.

## Deletion lifecycle
Deleting a project requires `confirm=<project_id>`; a project holding AI proposals, decisions or re-annotations needs a second explicit `erase_provenance=yes` (export first).
Afterwards only a counts-only tombstone (`project_deletions`) remains. Nothing is deleted implicitly.

## Export
`GET /api/projects/:id/export/provenance?format=csv|jsonl|json&table=units|proposals|legacy|reannotations&include_text=1&identify=1`
(owner/admin only). Participants are pseudonymised (`P_` + 12 hex of SHA-256(project|user)); e-mail addresses appear only with `identify=1`, which is for the project owner's own use.
Unit text is excluded unless `include_text=1`. CSV cells that start with `= + - @` are prefixed with `'` (JSONL/JSON are raw). Columns: see `PROVENANCE_COLUMNS` in `workers/api/src/phase2.ts` and `docs/DATA_DICTIONARY.md`.
