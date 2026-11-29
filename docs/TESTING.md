# Testing

Counts below are produced by running the commands; they are evidence for the commit they were run on, not a guarantee of absence of defects.

| Suite | Command | Needs | Proves |
|---|---|---|---|
| Unit (worker) | `npm run test:api` | nothing | importer validation, chunking (incl. essay/document splitting, ids and positions, model context text), password hashing, Cloudflare Access token verification (forged/unsigned/expired/foreign tokens rejected), cookie signature, transition truth table (hand-computed), Cohen's κ incl. undefined cases, ED-AL entropy / k-center / seeded shuffle (values pinned to an independent Python implementation), LLM output parsing |
| Unit (web) | `npm run test:web` | nothing | IRR maths, offline queue, **i18n completeness** (all three languages have identical keys and placeholders; every literal key used by the Phase 2 UI exists) |
| Integration | `npm run test:integration` | local `wrangler dev` (started by the script), LLM stub | H1 freeze, exact `proposal_id` attribution, Accept All atomicity/idempotency, regeneration, invalid model output, provider failures (429/401/500/timeout), ED-AL runs, re-annotation, export schema/escaping, deletion lifecycle, session cookie attributes, importer through HTTP, essay import + document-context endpoint (members only, cross-project 404) + model context scope recorded per proposal, account passwords (first sign-in sets it, wrong password, lockout, session bound to password, invited accounts, no hash in any response), forged Access JWT / unsigned cookie / header identity all refused, cross-site writes (foreign origin, form/plain-text body) refused, `/api/health` reports the deployed commit, 100 concurrent sessions, Python reconstruction of a real export (incl. essays) |
| DB post-run | part of `test:integration` | the state left by the run | DB triggers and CHECK constraints reject direct UPDATE/DELETE of immutable rows; no orphan rows; tombstone holds counts only |
| Migration safety | `npm run test:migration` | local D1 + `sqlite3` | applying migrations 0015–0018 to a fixture of the real v1.0 schema leaves every pre-existing row byte-identical, legacy units stay non-document units, legacy accounts start without a password (95 checks) and `PRAGMA integrity_check`/FK check pass |
| Python reconstruction | `npm run test:provenance-py` | python3 | transitions, κ and essay reconstruction recomputed by an independent implementation match fixtures worked out by hand; `--export`/`--db` modes audit real data |
| Full-context demo | `npm run demo:full-context` | local `wrangler dev` (started by the script), python3 | essay (document scope) and dialogue run end to end with synthetic fixtures; Python reconstruction 0 mismatches, essay rebuilt byte-identical, dashboard = recomputation, deterministic diagnostics (10 checks) |
| Browser | `npm run test:browser` | Playwright browsers (`npx playwright install`) | real-UI end-to-end for sentence / dialogue / generic / essay (TXT and CSV, whole essay shown with the unit highlighted) input, sign-in with password, Accept All with slow and failing suggestions (cannot run early, exact batch, recovery), malformed-file messages, Phase 2 accept / change / Accept All, refresh safety, export, ED-AL + re-annotation, zh-Hans UI, responsive overflow, and a runtime guard against removed endpoints, dialogs, 404/405/410/5xx |
| Contract | `npm run check:contract` | nothing | static: every `/api/projects|auth|health` call in the web app has a worker route |

## Running a single browser project
`PLAYWRIGHT_BASE_URL=http://127.0.0.1:4173 npx playwright test --project=webkit` against servers you started yourself (`node scripts/e2e-api.mjs` and `npx vite preview --port 4173` in `apps/web`); without `PLAYWRIGHT_BASE_URL` the config starts both.

## What is not proven
* Real LLM providers are not called in CI (no keys). Provider failure handling is tested against a stub that returns 429/401/500/junk. `QWEN_API_KEY=… node scripts/live-provider-smoke.mjs --out report.json` runs a minimal check against the real provider (zero-shot, few-shot, custom, essay context, H2, export, invalid key); it exits 2 when no key is set.
* Browser tests run against a local worker, not the hosted deployment. `node scripts/hosted-smoke.mjs --web <url> [--api <url>] [--expect-commit <sha>]` is the post-deploy check of a hosted instance (see DEPLOYMENT.md); it needs network access to that instance and is not part of CI.
* Skipped or blocked tests are reported separately in the handoff package, never as passes.
