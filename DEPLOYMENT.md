# MNotation Deployment

## Production

1. Set Worker secrets:
   - `AUTH_COOKIE_SECRET`
   - `QWEN_API_KEY` (optional)
   - Optional V3: `CUSTOM_LLM_BASE_URL`, `CUSTOM_LLM_API_KEY`, `CUSTOM_LLM_MODEL` (Ollama/vLLM OpenAI-compatible)
2. Web build optional: `VITE_SENTRY_DSN` for frontend error reporting (`@sentry/react`).
3. Apply D1 migrations (includes `0014_v3_features.sql`: span annotations, audit, webhooks, LLM confidence, etc.):
   - `npm run d1:migrate:remote`
4. Deploy API:
   - `npx wrangler deploy`
5. Deploy web:
   - `npm run build:web`
   - `npx wrangler pages deploy apps/web/dist --project-name=mnotation --branch=main`

## Staging

1. Create staging D1 and replace `database_id` in `wrangler.toml` under `env.staging`.
2. Ensure staging uses separate secrets:
   - `npx wrangler secret put AUTH_COOKIE_SECRET --env staging`
3. Apply staging migrations:
   - `npx wrangler d1 migrations apply mnotation_db_staging --env staging --remote`
4. Deploy staging API:
   - `npx wrangler deploy --env staging`
5. Run E2E against staging explicitly:
   - `API_BASE=https://<staging-worker-url> node scripts/e2e_full_test.mjs`

## Release Checks

- Confirm `apps/web/public/_headers` `connect-src` contains the correct API origin.
- Confirm CORS `ALLOWED_ORIGINS` includes the deployed frontend origin.
- Confirm D1 migrations are up to date before deployment.
# MNotation Deployment Runbook

## 1) Create Cloudflare Resources

```bash
wrangler d1 create mnotation_db
wrangler r2 bucket create mnotation-uploads
```

Update `database_id` in `wrangler.toml`.

## 2) Apply Migrations

```bash
wrangler d1 migrations apply mnotation_db --remote
```

## 3) Set Worker Secrets

```bash
wrangler secret put QWEN_API_KEY
wrangler secret put QWEN_BASE_URL
wrangler secret put OPENAI_API_KEY
wrangler secret put CF_ACCESS_TEAM_DOMAIN
wrangler secret put CF_ACCESS_AUD
```

## 4) Deploy API Worker

```bash
wrangler deploy
```

## 5) Deploy Frontend (Pages)

```bash
cd apps/web
npm run build
wrangler pages deploy dist --project-name mnotation
```

## 6) Configure Cloudflare Access

Create an Access application for the frontend domain and include allowed emails/groups.

The backend reads identity from `Cf-Access-Jwt-Assertion`.

---

## E1 additions (v1.1.0)

* **Back up first** — see [docs/BACKUP_RECOVERY.md](docs/BACKUP_RECOVERY.md). Migrations 0015/0016 are additive only.
* **Pages ↔ Worker split.** The Pages Function proxy (`apps/web/functions/api/[[path]].ts`) sends `/api/auth/`, `/api/projects/*`, `/api/llm/ping` and `/api/health` to the V2 worker (`mnotation-api`) and everything else to the V1 workshop backend. This repository contains only the V2 worker. The web build hides V1 pages unless `VITE_ENABLE_V1_WORKSHOP=true`.
* **Updating the hosted app requires deploying both halves**: `npx wrangler deploy` (worker) and `npm run build:web && npx wrangler pages deploy apps/web/dist --project-name=mnotation --branch=main` (web). Pushing to GitHub alone does **not** update the hosted app; `.github/workflows/deploy.yml` deploys only for pushes to `main` and needs the `CLOUDFLARE_API_TOKEN` repository secret. The branch/PR workflow `ci.yml` never deploys and uses no secrets.
* **Verify a deployment** with an isolated demo project: sign in, create a project from `apps/web/public/examples/sentence_example.csv`, label, set provider *mock*, open Phase 2, accept, export. Do not run load or destructive tests against production.
* Required Worker secret: `AUTH_COOKIE_SECRET`. Optional: `QWEN_API_KEY`, `OPENAI_API_KEY`, `CUSTOM_LLM_*`. `LLM_FORCE_MOCK=true` forces the mock provider for a whole deployment (demo environments).
