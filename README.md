# MNotation

MNotation is an open-source, browser-based tool for collaborative qualitative coding with a recorded **human → AI → human** workflow:
participants first label units on their own (**H1**), may then see an AI suggestion (**A**) and record a final label (**H2**).
Every step is stored with its provenance, so decision traceability, interpretive reasoning and coding quality stay distinguishable.

* Input modes: **sentence**, **dialogue**, **generic**, **document (essay)** — see [docs/INPUT_FORMATS.md](docs/INPUT_FORMATS.md).
* Languages: English, 简体中文, 繁體中文.
* Stack: Cloudflare Workers (Hono) + D1 + R2 + Durable Objects; React 19 + Vite.

## Reviewer quick start (no account, no API key, about 10 minutes)

Requirements: Node.js 20+, npm, Git. Nothing else — no Cloudflare account, no LLM key.

```bash
git clone https://github.com/XianghuiMeng-1020/MNotation.git && cd MNotation
git checkout e1-engineering-gate           # until merged
npm ci --ignore-scripts && npm rebuild esbuild workerd
cp .dev.vars.example .dev.vars             # placeholders only
```

Terminal 1 — API with a fresh local database (migrations applied automatically):

```bash
node scripts/e2e-api.mjs                   # http://127.0.0.1:8787
```

Terminal 2 — web app:

```bash
npm run dev:web                            # http://localhost:5173 (proxies /api to 8787)
```

Then open <http://localhost:5173>, sign in with any e-mail, and follow [docs/USER_GUIDE.md](docs/USER_GUIDE.md): create a project, choose an example file
(`apps/web/public/examples/*`), label, switch the project's LLM provider to **mock** in *AI-assisted review → Manage*, review suggestions, export provenance.
The mock provider is a deterministic placeholder (pages are badged **DEMO**); it is not evidence of model quality.

## Verify the software yourself

| Command | What it checks |
|---|---|
| `npm run typecheck` | worker + web TypeScript |
| `npm run check:contract` | every API path the web app calls is served by the worker |
| `npm run test:unit` | worker + web unit tests (importer, transitions, ED-AL maths, i18n completeness, …) |
| `npm run test:integration` | real local Worker + D1: Phase 2 invariants, exact attribution, bulk atomicity, ED-AL, deletion lifecycle, DB triggers |
| `npm run test:migration` | applies the new migrations to the real v1.0 schema + fixture data and proves existing rows are unchanged |
| `npm run test:provenance-py` | independent Python recomputation of transitions and Cohen's κ |
| `npm run test:browser` | Playwright, real browser, all input modes end to end (`test:browser:all` = chromium, firefox, webkit, mobile viewports) |

See [docs/TESTING.md](docs/TESTING.md) for what each suite does and does not prove.

## Documentation
[USER_GUIDE](docs/USER_GUIDE.md) · [INPUT_FORMATS](docs/INPUT_FORMATS.md) · [PROVENANCE](docs/PROVENANCE.md) · [DATA_DICTIONARY](docs/DATA_DICTIONARY.md) · [RE_ANNOTATION](docs/RE_ANNOTATION.md) ·
[API](docs/API.md) · [DEPLOYMENT](DEPLOYMENT.md) · [BACKUP_RECOVERY](docs/BACKUP_RECOVERY.md) · [PRIVACY_SECURITY](docs/PRIVACY_SECURITY.md) · [TESTING](docs/TESTING.md) · [TROUBLESHOOTING](docs/TROUBLESHOOTING.md) · [KNOWN_LIMITATIONS](docs/KNOWN_LIMITATIONS.md) · [CHANGELOG](CHANGELOG.md)

## Repository layout
`apps/web` (React/Vite) · `workers/api` (Worker API) · `db/migrations` (D1) · `scripts` (test harnesses, contract check, Python reconstruction) · `tests/e2e` (Playwright) · `docs`.

## Licence
MIT — see [LICENSE](LICENSE). Citation metadata: [CITATION.cff](CITATION.cff).
