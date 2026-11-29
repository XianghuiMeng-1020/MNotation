# API (V2 worker)

All routes are under `/api`, JSON in/out, cookie-session authenticated (`/api/auth/*`). Errors are `{ "error": "<code>", "message": "<human text>" }`; the web client maps codes to translated messages.
The authoritative list is the router code; `npm run check:contract` verifies that every call the web app makes has a matching route.

| Area | Routes (prefix `/api/projects/:id` unless noted) |
|---|---|
| Health/auth | `GET /api/health` → `{ status, time, commit }` (`commit` = deployed Git SHA or `null`), `POST /api/auth/login` `{ email, password, name? }` (an account without a password gets this one, ≥ 10 characters; otherwise it must match — `invalid_credentials` 401, `password_too_short` 400, `too_many_attempts` 429), `GET /api/auth/me`, `POST /api/auth/logout` |
| Projects | `GET/POST /api/projects`, `GET/DELETE /api/projects/:id` (DELETE needs `?confirm=<id>`, plus `&erase_provenance=yes` when provenance exists) |
| Data | `POST /datasets/upload`, `POST /datasets/:ds/preview`, `POST /datasets/:ds/configure`, `POST /datasets/:ds/process`, `GET /data-items`, `GET/POST /coding-scheme`, `POST /assignments/generate` |
| Phase 1 | `GET /labeling/next` (returns `doc_id`, `unit_index` for document units), `POST /labeling/submit`, `POST /labeling/undo` |
| Document context | `GET /items/:itemId/document-context` — members only (403 otherwise; 404 if the unit is not in this project). Returns `{ document: null }` for non-document units, else `{ document: { doc_id, doc_title, dataset_id, target_item_id, target_index, units: [{ item_id, unit_index, paragraph_index, text }] } }` — essay text only, never labels or AI output |
| Phase 2 | `GET /phase2/state`, `POST /phase2/settings`, `POST /phase2/open`, `POST /phase2/proposal`, `POST /phase2/proposals/generate-batch`, `GET /phase2/units`, `POST /phase2/decide`, `POST /phase2/accept-all`, `GET /phase2/dashboard` |
| Provenance export | `GET /export/provenance` (see PROVENANCE.md) |
| ED-AL / re-annotation | `POST /al/run`, `POST /al/run-step`, `GET /al/status`, `GET /al/scores`, `POST /al/publish`, `GET /al/results`, `GET /reannotation/units`, `POST /reannotation/submit` |

Phase 2 request shapes:
* `POST /phase2/settings` accepts, among others, `llm_context_scope: "document"|"unit"` (default `document`; any other value is 400). Proposals carry the scope used in `context_scope`.
* `POST /phase2/proposal` `{ item_id, prompt_condition, custom_prompt_text?, regenerate? }`
* `POST /phase2/decide` `{ item_id, proposal_id, action: "accept"|"override", final_label?, explanation?, confidence?, active_ms?, client_request_id? }`
* `POST /phase2/accept-all` `{ prompt_condition, items: [{item_id, proposal_id}], expected_count?, client_request_id? }` — atomic, idempotent.

Error codes of note: `h1_required`, `phase2_closed`, `already_decided`, `idempotency_conflict`, `batch_rejected` (409, with `problems[]`), `count_mismatch`, `invalid_model_output`, `llm_rate_limited`, `llm_timeout`, `llm_auth_error`, `llm_upstream_error`, `no_llm_provider`, `provenance_present`, `confirmation_required`.
