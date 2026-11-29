# Changelog

## [1.1.0] — unreleased (branch `e1-engineering-gate`)
### Fixed
* Reviewer-reported "Failed to process file. Please try again." — uploads are validated up front with specific, actionable messages (code, line, field, hint); malformed files can no longer silently create data.
* Safari/WebKit login: the session cookie was always `Secure`, which WebKit drops on http, so every request after login was "unauthorized". Over http a `Lax` cookie is used; https is unchanged.
* The legacy AI-labelling endpoints exposed the "latest" AI label before a participant's own decision; they are removed or gated. Accept All previously accepted proposals the participant never saw; it now sends and checks the exact displayed list.
* Login overwrote the display name on every request.
* **Security — authentication bypass:** a `Cf-Access-Jwt-Assertion` header was trusted without signature verification, so anyone could assert any identity directly against the Worker. It is now accepted only when Cloudflare Access is configured (`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`) and the token is RS256-signed by the team's published keys for that audience and issuer and not expired.
* **Security — identity by assertion:** e-mail-only sign-in let anyone sign in as any address (including a project owner). Accounts now have a password (see *Added*). Unsigned session cookies are no longer accepted when `AUTH_COOKIE_SECRET` is missing; cookie signatures are compared in constant time.
* **Security — cross-site request forgery:** over https the session cookie is `SameSite=None` and request bodies were parsed as JSON whatever their content type, so a foreign web page could make a signed-in user's browser change data (e.g. add a project member) with a form post. State-changing requests are now refused from origins that are neither allowed (`ALLOWED_ORIGINS`) nor the API's own host, and form/plain-text bodies are refused (415).
* Accept All could be pressed while suggestions were still loading, so it silently covered only the suggestions that had arrived. It is now disabled until every requested suggestion has loaded or failed; the dialog lists exactly which units are included and warns about units without a suggestion.
* The V1 admin session CSV export did not neutralise spreadsheet formulas in participant-supplied ids.
### Added
* **Full-essay context** (`essay_sentences` / `essay_paragraphs` chunking modes): complete essays are imported (TXT with `---` separators, or one essay per CSV/JSON/XLSX row, or one DOCX/PDF), every unit keeps its essay id and position, participants code with the whole essay shown and the unit highlighted (Phase 1; Phase 2 behind *Show document*), the model can receive the essay with the unit marked (Phase 2 setting `llm_context_scope`, recorded per proposal as `context_scope`), and exports carry `doc_id` / `unit_index_in_doc`; `scripts/reconstruct_provenance.py --documents-out` rebuilds the essays from an export.
* **Account passwords:** the first sign-in with an e-mail sets its password (at least 10 characters, PBKDF2-SHA256); later sign-ins require it; 10 failed attempts lock that e-mail for 15 minutes; sessions are bound to the current password, so all sessions issued before this version end.
* `scripts/live-provider-smoke.mjs`: a minimal smoke test against a real Qwen (DashScope) key through the full application path.
* `npm run demo:full-context` (`demo/full-context/`): reproducible essay + dialogue demonstration with synthetic fixtures, Python reconstruction and disagreement diagnostics; runs in CI.
* `scripts/hosted-smoke.mjs`: post-deploy check of a hosted instance with one synthetic project; `GET /api/health` reports the deployed commit. The deploy workflow refuses to deploy while production migrations are pending and publishes the web app only after the Worker.
* Native Phase 2 (H1 → A → H2): append-only AI proposals, immutable H2 decisions bound to the exact `proposal_id`, atomic idempotent Accept All, session-wide H1 freeze after first AI exposure, five transition categories, provenance export (CSV/JSONL/JSON), dashboard.
* ED-AL entropy–diversity selection and a separate re-annotation round (ported from V1 with documented deviations).
* Mock provider for key-less demos (flagged DEMO), provider failure handling, deletion lifecycle with counts-only tombstones.
* Input modes documented with working examples (`apps/web/public/examples`), three-language UI for all new pages.
* Test suites: unit, integration, DB post-run, legacy-migration safety, independent Python reconstruction, Playwright end-to-end; GitHub Actions CI.
### Changed
* The V1 workshop pages are behind `VITE_ENABLE_V1_WORKSHOP` (off by default); the web app no longer calls endpoints the V2 worker does not serve.
### Migrations
* `0015_provenance.sql`, `0016_exposure_reannotation.sql`, `0017_document_context.sql` (nullable `ai_proposals.context_scope`, one index), `0018_account_password.sql` (nullable `users.password_hash`, `users.password_set_at`) — additive only.
