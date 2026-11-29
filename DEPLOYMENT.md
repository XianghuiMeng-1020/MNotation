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
   - `npx wrangler deploy --env staging --var GIT_SHA:$(git rev-parse HEAD)`
5. Run the post-deploy smoke test against staging:
   - publish the same commit's web build as a Pages preview (not production): `npm run build:web && npx wrangler pages deploy apps/web/dist --project-name=mnotation --branch=staging` → `https://staging.mnotation.pages.dev`
   - `node scripts/hosted-smoke.mjs --web https://staging.mnotation.pages.dev --api https://<staging-worker-url> --expect-commit <sha>` (the Worker needs `--var GIT_SHA:<sha>` at deploy for the commit check). The preview's own `/api` proxy points at production, so always pass `--api` here.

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

* **Back up first** — see [docs/BACKUP_RECOVERY.md](docs/BACKUP_RECOVERY.md). Migrations 0015–0018 are additive only (new tables, triggers, one index, nullable columns).
* **Order matters: migrate, then merge.** `deploy.yml` deploys the Worker and then the web app on every push to `main`, but it never migrates the database; it refuses to deploy while production D1 has pending migrations. So: back up → `npm run d1:migrate:remote` → merge (or re-run the failed Deploy workflow).
* **Sign-in changes on upgrade (0018).** After the new Worker is live, every existing session ends and every account sets its password at its next sign-in. **The project owners must sign in immediately after the deployment** so that nobody else claims their account first. `PASSWORD_HASH_ITERATIONS` (default 100 000, range 10 000–100 000) may be lowered only if the Workers plan's CPU limit rejects sign-ins (about 15 ms of CPU per sign-in at 100 000 iterations was measured locally).
* **Cloudflare Access** is honoured only when both `CF_ACCESS_TEAM_DOMAIN` (e.g. `yourteam.cloudflareaccess.com`) and `CF_ACCESS_AUD` (the Access application's audience tag) are set; the assertion's signature, audience, issuer and expiry are then verified.
* **Pages ↔ Worker split.** The Pages Function proxy (`apps/web/functions/api/[[path]].ts`) sends `/api/auth/`, `/api/projects/*`, `/api/llm/ping` and `/api/health` to the V2 worker (`mnotation-api`) and everything else to the V1 workshop backend. This repository contains only the V2 worker. The web build hides V1 pages unless `VITE_ENABLE_V1_WORKSHOP=true`.
* **Updating the hosted app requires deploying both halves**: `npx wrangler deploy` (worker) and `npm run build:web && npx wrangler pages deploy apps/web/dist --project-name=mnotation --branch=main` (web). Pushing to GitHub alone does **not** update the hosted app; `.github/workflows/deploy.yml` deploys only for pushes to `main` and needs the `CLOUDFLARE_API_TOKEN` repository secret. The branch/PR workflow `ci.yml` never deploys and uses no secrets.
* **Which commit is live?** `GET /api/health` returns `commit` (the deploy workflow passes `GIT_SHA`); Pages deployments carry the same commit hash. A Worker deployed by hand without `--var GIT_SHA:<sha>` reports `null`.
* **Verify a deployment** with `node scripts/hosted-smoke.mjs --web https://mnotation.pages.dev --expect-commit <sha> --out hosted-smoke.json` (staging Worker: add `--api https://mnotation-api-staging.<account>.workers.dev`). From a clean client it opens the site, checks the live commit and that a forged Access header is refused, then in one synthetic project (3 throw-away `@example.org` accounts, the published example CSV, demo provider) runs Phase 1, Phase 2 with accept / override / Accept All, all exports, an independent Python reconstruction compared with the dashboard, and deletes the project. The accounts remain (there is no account deletion). Do not run load or destructive tests against production.
* **Staging shares the R2 bucket** `mnotation-uploads` with production (`wrangler.toml`). Uploads are stored under per-dataset keys, so nothing is overwritten, but staging uploads land in the production bucket; give staging its own bucket if that matters.
* Required Worker secret: `AUTH_COOKIE_SECRET`. Optional: `QWEN_API_KEY`, `OPENAI_API_KEY`, `CUSTOM_LLM_*`. `LLM_FORCE_MOCK=true` forces the mock provider for a whole deployment (demo environments).
