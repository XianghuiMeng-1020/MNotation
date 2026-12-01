# MNotation

MNotation is an open-source, browser-based tool for collaborative qualitative coding with a recorded **human → AI → human** workflow:
participants first label units on their own (**H1**), may then see an AI suggestion (**A**) and record a final label (**H2**).
Every step is stored with its provenance, so decision traceability, interpretive reasoning and coding quality stay distinguishable.

* Input modes: **sentence**, **dialogue**, **generic**, **document (essay)** — see [docs/INPUT_FORMATS.md](docs/INPUT_FORMATS.md).
* Languages: English, 简体中文, 繁體中文.
* Stack: Cloudflare Workers (Hono) + D1 + R2 + Durable Objects; React 19 + Vite.

## Hosted reviewer demonstration

**<https://mnotation-demo.pages.dev>** is a public demonstration of release v1.1.1. Open it, register with any e-mail address and a password of at least 10 characters (no invitation or key needed), create a project, choose an example file from `apps/web/public/examples` (the upload step lists them), code in Phase 1, switch the project to Phase 2, review suggestions, open the dashboard and export the provenance records. Follow [docs/USER_GUIDE.md](docs/USER_GUIDE.md).

* The demonstration uses its own database and file store. It holds no research data and cannot reach the research deployment.
* Its AI suggestions come from a **deterministic mock provider** (badged DEMO); no language-model key is configured or used and no paid service can be called. The suggestions are not model results.
* It is **not** the research deployment. The research deployment (`mnotation.pages.dev`) is closed: accounts need an activation code issued by the operator, and open registration is disabled.
* Data entered in the demonstration may be deleted at any time. Do not enter confidential or personal data.

## Reviewer quick start (no account, no API key, about 10 minutes)

Requirements: Node.js 20+, npm, Git. Nothing else — no Cloudflare account, no LLM key. This runs the same demonstration locally.

```bash
git clone https://github.com/XianghuiMeng-1020/MNotation.git && cd MNotation
git checkout v1.1.1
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

Then open <http://localhost:5173>. The worker started above is the reviewer demonstration: a brand-new e-mail can choose a password (at least 10 characters). An e-mail that already has an account still needs an activation code, and a demonstration account cannot call a paid model. Follow [docs/USER_GUIDE.md](docs/USER_GUIDE.md): create a project, choose an example file
(`apps/web/public/examples/*`), label, switch the project's provider to **Demonstration (no network, no key)** in *AI-assisted review (Phase 2) → Phase 2 controls & dashboard*, review suggestions, export provenance.
The mock provider is a deterministic placeholder (pages are badged **DEMO**); it is not evidence of model quality.

## For researchers: what you need to know

* **Projects.** A project holds one dataset, one coding scheme (your labels) and its members. The owner imports data, defines labels, invites coders and opens Phase 2.
* **Input files and modes.** Pick the mode that matches your unit of analysis ([INPUT_FORMATS](docs/INPUT_FORMATS.md) has a working example of each):
  *sentence* (one sentence per row), *dialogue* (one turn per row, speaker kept), *generic* (any record with a text field),
  *document / essay* (complete essays; each sentence or paragraph is coded **with the whole essay shown** and the unit highlighted).
* **Two phases.** Phase 1: every participant labels units on their own (H1); no AI output is visible. Phase 2 (opened by the owner): the participant sees an AI suggestion (A) and records a final label (H2) by accepting, changing, or Accept All (only after every suggestion has loaded; the exact list is shown first).
* **Without any credentials.** Choose the provider *Demonstration (no network, no key)* in *AI-assisted review (Phase 2) → Phase 2 controls & dashboard*. Suggestions are deterministic placeholders, badged DEMO, and must not be reported as model results.
* **With a real model.** Set `QWEN_API_KEY` (DashScope, model `qwen-plus`), `OPENAI_API_KEY`, or `CUSTOM_LLM_BASE_URL` (any OpenAI-compatible server) as a Worker secret (locally in `.dev.vars`), then choose provider *live*. Check the key first with `QWEN_API_KEY=… node scripts/live-provider-smoke.mjs`.
* **What is sent to the provider.** The prompt, the allowed labels and the unit text; for essays (default) also the essay around the unit, up to 8 000 characters. Never participant identities, e-mails or human labels. Details: [PRIVACY_SECURITY](docs/PRIVACY_SECURITY.md).
* **Provenance and export.** Every H1, every AI suggestion (with prompt condition, model and context scope) and every H2 (with interaction type) is stored unchangeably; *Manage → Export* writes CSV/JSONL/JSON ([DATA_DICTIONARY](docs/DATA_DICTIONARY.md)). `python3 scripts/reconstruct_provenance.py --export units.jsonl` independently recomputes the transition categories and Cohen's κ, and with `--documents-out essays.json` rebuilds the essays in order. Human–AI κ is agreement, not inter-rater reliability.
* **Problems?** [TROUBLESHOOTING](docs/TROUBLESHOOTING.md). **Limits** of this version: [KNOWN_LIMITATIONS](docs/KNOWN_LIMITATIONS.md).

## Verify the software yourself

| Command | What it checks |
|---|---|
| `npm run typecheck` | worker + web TypeScript |
| `npm run check:contract` | every API path the web app calls is served by the worker |
| `npm run test:unit` | worker + web unit tests (importer, transitions, ED-AL maths, i18n completeness, …) |
| `npm run test:integration` | real local Worker + D1: Phase 2 invariants, exact attribution, bulk atomicity, ED-AL, deletion lifecycle, DB triggers |
| `npm run test:migration` | applies the new migrations to the real v1.0 schema + fixture data and proves existing rows are unchanged |
| `npm run test:provenance-py` | independent Python recomputation of transitions and Cohen's κ |
| `npm run demo:full-context` | whole workflow on an essay (coded in full context) and a dialogue with synthetic fixtures, checked by the Python script; see [demo/full-context](demo/full-context/README.md) |
| `npm run demo:full-context` | whole workflow on an essay (coded in full context) and a dialogue with synthetic fixtures, checked by the Python script; see [demo/full-context](demo/full-context/README.md) |
| `npm run test:browser` | Playwright, real browser, all input modes end to end (`test:browser:all` = chromium, firefox, webkit, mobile viewports) |

See [docs/TESTING.md](docs/TESTING.md) for what each suite does and does not prove.

## Documentation
[USER_GUIDE](docs/USER_GUIDE.md) · [INPUT_FORMATS](docs/INPUT_FORMATS.md) · [PROVENANCE](docs/PROVENANCE.md) · [DATA_DICTIONARY](docs/DATA_DICTIONARY.md) · [RE_ANNOTATION](docs/RE_ANNOTATION.md) ·
[API](docs/API.md) · [DEPLOYMENT](DEPLOYMENT.md) · [BACKUP_RECOVERY](docs/BACKUP_RECOVERY.md) · [PRIVACY_SECURITY](docs/PRIVACY_SECURITY.md) · [TESTING](docs/TESTING.md) · [TROUBLESHOOTING](docs/TROUBLESHOOTING.md) · [KNOWN_LIMITATIONS](docs/KNOWN_LIMITATIONS.md) · [CHANGELOG](CHANGELOG.md)

## Repository layout
`apps/web` (React/Vite) · `workers/api` (Worker API) · `db/migrations` (D1) · `scripts` (test harnesses, contract check, Python reconstruction) · `tests/e2e` (Playwright) · `docs`.

## Licence
MIT — see [LICENSE](LICENSE). Citation metadata: [CITATION.cff](CITATION.cff).
