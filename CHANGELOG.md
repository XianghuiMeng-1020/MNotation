# Changelog

## [1.1.0] — unreleased (branch `e1-engineering-gate`)
### Fixed
* Reviewer-reported "Failed to process file. Please try again." — uploads are validated up front with specific, actionable messages (code, line, field, hint); malformed files can no longer silently create data.
* Safari/WebKit login: the session cookie was always `Secure`, which WebKit drops on http, so every request after login was "unauthorized". Over http a `Lax` cookie is used; https is unchanged.
* The legacy AI-labelling endpoints exposed the "latest" AI label before a participant's own decision; they are removed or gated. Accept All previously accepted proposals the participant never saw; it now sends and checks the exact displayed list.
* Login overwrote the display name on every request.
### Added
* Native Phase 2 (H1 → A → H2): append-only AI proposals, immutable H2 decisions bound to the exact `proposal_id`, atomic idempotent Accept All, session-wide H1 freeze after first AI exposure, five transition categories, provenance export (CSV/JSONL/JSON), dashboard.
* ED-AL entropy–diversity selection and a separate re-annotation round (ported from V1 with documented deviations).
* Mock provider for key-less demos (flagged DEMO), provider failure handling, deletion lifecycle with counts-only tombstones.
* Input modes documented with working examples (`apps/web/public/examples`), three-language UI for all new pages.
* Test suites: unit, integration, DB post-run, legacy-migration safety, independent Python reconstruction, Playwright end-to-end; GitHub Actions CI.
### Changed
* The V1 workshop pages are behind `VITE_ENABLE_V1_WORKSHOP` (off by default); the web app no longer calls endpoints the V2 worker does not serve.
### Migrations
* `0015_provenance.sql`, `0016_exposure_reannotation.sql` — additive only.
