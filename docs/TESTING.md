# Testing

Counts below are produced by running the commands; they are evidence for the commit they were run on, not a guarantee of absence of defects.

| Suite | Command | Needs | Proves |
|---|---|---|---|
| Unit (worker) | `npm run test:api` | nothing | importer validation, chunking, transition truth table (hand-computed), Cohen's κ incl. undefined cases, ED-AL entropy / k-center / seeded shuffle (values pinned to an independent Python implementation), LLM output parsing |
| Unit (web) | `npm run test:web` | nothing | IRR maths, offline queue, **i18n completeness** (all three languages have identical keys and placeholders; every literal key used by the Phase 2 UI exists) |
| Integration | `npm run test:integration` | local `wrangler dev` (started by the script), LLM stub | H1 freeze, exact `proposal_id` attribution, Accept All atomicity/idempotency, regeneration, invalid model output, provider failures (429/401/500/timeout), ED-AL runs, re-annotation, export schema/escaping, deletion lifecycle, session cookie attributes, importer through HTTP |
| DB post-run | part of `test:integration` | the state left by the run | DB triggers and CHECK constraints reject direct UPDATE/DELETE of immutable rows; no orphan rows; tombstone holds counts only |
| Migration safety | `npm run test:migration` | local D1 + `sqlite3` | applying migrations 0015/0016 to a fixture of the real v1.0 schema leaves every pre-existing row byte-identical (92 checks) and `PRAGMA integrity_check`/FK check pass |
| Python reconstruction | `npm run test:provenance-py` | python3 | transitions and κ recomputed by an independent implementation match fixtures worked out by hand; `--export`/`--db` modes audit real data |
| Browser | `npm run test:browser` | Playwright browsers (`npx playwright install`) | real-UI end-to-end for sentence / dialogue / generic / essay input, malformed-file messages, Phase 2 accept / change / Accept All, refresh safety, export, ED-AL + re-annotation, zh-Hans UI, responsive overflow, and a runtime guard against removed endpoints, dialogs, 404/405/410/5xx |
| Contract | `npm run check:contract` | nothing | static: every `/api/projects|auth|health` call in the web app has a worker route |

## Running a single browser project
`PLAYWRIGHT_BASE_URL=http://127.0.0.1:4173 npx playwright test --project=webkit` against servers you started yourself (`node scripts/e2e-api.mjs` and `npx vite preview --port 4173` in `apps/web`); without `PLAYWRIGHT_BASE_URL` the config starts both.

## What is not proven
* Real LLM providers are not called in CI (no keys). Provider failure handling is tested against a stub that returns 429/401/500/junk.
* Browser tests run against a local worker, not the hosted deployment.
* Skipped or blocked tests are reported separately in the handoff package, never as passes.
