# MNotation Deployment

## Production

1. Set Worker secrets:
   - `AUTH_COOKIE_SECRET`
   - `OPERATOR_TOKEN` (issues activation and password-reset codes; the route is hidden when this is unset)
   - `QWEN_API_KEY` (optional; China keys use the default DashScope endpoint, international keys also need `QWEN_BASE_URL`)
   - Optional V3: `CUSTOM_LLM_BASE_URL`, `CUSTOM_LLM_API_KEY`, `CUSTOM_LLM_MODEL` (Ollama/vLLM OpenAI-compatible)
2. Web build optional: `VITE_SENTRY_DSN` for frontend error reporting (`@sentry/react`).
3. Apply D1 migrations (includes `0014_v3_features.sql`: span annotations, audit, webhooks, LLM confidence, etc.):
   - `npm run d1:migrate:remote`
4. Deploy API:
   - `npx wrangler deploy`
5. Set the production Pages project variables, then deploy web. Missing variables make `/api` return 503 and call nothing.
   - `APP_ENV=production`
   - `V2_API_ORIGIN=https://mnotation-api.xmeng19.workers.dev`
   - `V1_API_ORIGIN=https://sentence-labeling-api.xmeng19.workers.dev`
   - `npm run build:web`
   - From `apps/web`, so Wrangler compiles `functions/`: `npx --prefix .. wrangler pages deploy dist --project-name=mnotation --branch=main`

## Staging

Staging is a separate stack. It must not call the production Worker, the production D1 database, the production R2 bucket, or the historical V1 backend, and it must not hold production secrets or research data.

1. Create the staging resources if they do not exist. Do not reuse the production names.
   - `npx wrangler d1 create mnotation_db_staging` and put that `database_id` under `[env.staging]` in `wrangler.toml` (already `f3b771ca-657f-420f-a134-5c20cb4bd1c0`).
   - `npx wrangler r2 bucket create mnotation-uploads-staging` (`wrangler.toml` binds staging `UPLOADS` to this bucket).
2. Set staging secrets. They are not the production secrets.
   - `npx wrangler secret put AUTH_COOKIE_SECRET --env staging`
   - `npx wrangler secret put OPERATOR_TOKEN --env staging`
3. Apply staging migrations, including `0019_account_activation.sql`:
   - `npx wrangler d1 migrations apply mnotation_db_staging --env staging --remote`
4. Deploy the staging Worker:
   - `npx wrangler deploy --env staging --var GIT_SHA:$(git rev-parse HEAD)`
   - Do not set `REVIEWER_DEMO` or `ALLOW_SHORT_ACTIVATION`. A reviewer demonstration is a separate deployment, with `REVIEWER_DEMO=true` and `LLM_FORCE_MOCK=true`, and with no research data.
5. Set the staging Pages project variables before publishing the site. The proxy fails closed (503, and it does not call any backend) when they are missing, and it refuses a staging origin that is the production or V1 Worker.
   - `APP_ENV=staging`
   - `V2_API_ORIGIN=https://mnotation-api-staging.<account>.workers.dev`
   - Do not set `V1_API_ORIGIN` on staging. Paths that are not the V2 API return 410.
6. Publish the same commit's web build to the staging branch. Run the Pages deploy from `apps/web`. Wrangler 4.80 compiles `./functions` in that directory. Deploying `apps/web/dist` from the repository root uploads the static files and leaves `/api` as the SPA HTML.
   - `npm run build:web && cd apps/web && npx --prefix .. wrangler pages deploy dist --project-name=mnotation --branch=staging`
7. Smoke-test through the staging site's own `/api`, and require the commit from both that path and the staging Worker. A direct request to the Worker is not enough.
   - `OPERATOR_TOKEN=<staging token> node scripts/hosted-smoke.mjs --staging --web https://staging.mnotation.pages.dev --worker https://mnotation-api-staging.<account>.workers.dev --expect-commit <sha>`
   - `--staging` refuses `--api`. The script uses synthetic `@example.org` accounts and the demonstration provider.

## Release Checks

- Confirm `apps/web/public/_headers` `connect-src` is `'self'` for a site that uses the Pages `/api` proxy. Set `VITE_API_BASE` at build time only when the web app calls a Worker origin directly, and set it to that environment's own origin.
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
npm run build:web
cd apps/web
npx --prefix .. wrangler pages deploy dist --project-name=mnotation --branch=main
```

## 6) Configure Cloudflare Access

Create an Access application for the frontend domain and include allowed emails/groups.

The backend reads identity from `Cf-Access-Jwt-Assertion`.

---

## E1 additions (v1.1.0)

* **Back up first** — see [docs/BACKUP_RECOVERY.md](docs/BACKUP_RECOVERY.md). Migrations 0015–0019 are additive only (new tables, triggers, one index, nullable columns, and in 0019 a `demo` column defaulting to 0 plus the `account_activations` table).
* **Order matters: migrate, then merge.** `deploy.yml` deploys the Worker and then the web app on every push to `main`, but it never migrates the database; it refuses to deploy while production D1 has pending migrations. So: back up → `npm run d1:migrate:remote` → merge (or re-run the failed Deploy workflow).
* **Sign-in changes on upgrade (0018 and 0019).** After the new Worker is live, every existing session ends. An account that already has a password keeps it. An account that does not cannot be claimed by knowing its e-mail: the operator issues an activation code (`POST /api/operator/activations`, secret `OPERATOR_TOKEN`) and the owner sets a password with that code before general access is restored. Asking owners to sign in immediately is not the control. `PASSWORD_HASH_ITERATIONS` (default 100 000, range 10 000–100 000) may be lowered only if the Workers plan's CPU limit rejects sign-ins (about 15 ms of CPU per sign-in at 100 000 iterations was measured locally). Do not set `REVIEWER_DEMO` or `ALLOW_SHORT_ACTIVATION` on production.
* **Cloudflare Access** is honoured only when both `CF_ACCESS_TEAM_DOMAIN` (e.g. `yourteam.cloudflareaccess.com`) and `CF_ACCESS_AUD` (the Access application's audience tag) are set; the assertion's signature, audience, issuer and expiry are then verified. A request that reaches the Worker directly is not treated as authenticated by an unsigned header.
* **Pages ↔ Worker split.** The Pages Function (`apps/web/functions/api/[[path]].ts`) reads `APP_ENV`, `V2_API_ORIGIN` and `V1_API_ORIGIN` from the Pages project. Wrangler 4.80 compiles it only when the deploy working directory is `apps/web`. After publishing, `GET /api/health` on the site must be JSON; an HTML response means the proxy was not deployed. Production must set `APP_ENV=production`, `V2_API_ORIGIN=https://mnotation-api.xmeng19.workers.dev` and `V1_API_ORIGIN=https://sentence-labeling-api.xmeng19.workers.dev`. Anything else fails closed: 503 with no request sent, or 410 when the V1 origin is not exactly that host. Staging must set `APP_ENV=staging` and its own Worker origin, and it never forwards to V1. There is no hardcoded production fallback. This repository contains only the V2 worker. The web build hides V1 pages unless `VITE_ENABLE_V1_WORKSHOP=true`.
* **Updating the hosted app requires deploying both halves**: `npx wrangler deploy` (worker) and, from `apps/web`, `npx --prefix .. wrangler pages deploy dist --project-name=mnotation --branch=main` (web). Pushing to GitHub alone does **not** update the hosted app; `.github/workflows/deploy.yml` deploys only for pushes to `main` and needs the `CLOUDFLARE_API_TOKEN` repository secret. The branch/PR workflow `ci.yml` never deploys and uses no secrets.
* **Which commit is live?** `GET /api/health` returns `commit` (the deploy workflow passes `GIT_SHA`); Pages deployments carry the same commit hash. A Worker deployed by hand without `--var GIT_SHA:<sha>` reports `null`.
* **Verify a deployment** with `node scripts/hosted-smoke.mjs --web https://mnotation.pages.dev --expect-commit <sha> --out hosted-smoke.json`. Staging is the command in the Staging section above (`--staging --web --worker --expect-commit`); do not point the smoke test at the production Worker with `--api`. From a clean client it opens the site, checks the live commit and that a forged Access header is refused, then in one synthetic project (3 throw-away `@example.org` accounts, the published example CSV, demo provider) runs Phase 1, Phase 2 with accept / override / Accept All, all exports, an independent Python reconstruction compared with the dashboard, and deletes the project. On a deployment without `REVIEWER_DEMO`, set `OPERATOR_TOKEN` in the environment so the script can activate those synthetic accounts. The accounts remain (there is no account deletion). Do not run load or destructive tests against production.
* **Storage isolation.** Production `UPLOADS` is `mnotation-uploads`. Staging `UPLOADS` is `mnotation-uploads-staging`. Staging `ALLOWED_ORIGINS` lists the staging Pages origin and local development origins, not the production site. Create the staging bucket before the first staging deploy; a missing bucket fails the deploy rather than falling back to production.
* Required Worker secrets: `AUTH_COOKIE_SECRET`, `OPERATOR_TOKEN`. Optional: `QWEN_API_KEY`, `OPENAI_API_KEY`, `CUSTOM_LLM_*`. Set `QWEN_BASE_URL` to the endpoint for the region that issued the key. The full application-path smoke used `https://cn-beijing.maas.qwencloudapi.com/compatible-mode/v1`. The Worker default (`https://dashscope.aliyuncs.com/compatible-mode/v1`) received only a separate short request, so do not treat it as the verified application path. An international key uses `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. `LLM_FORCE_MOCK=true` forces the mock provider for a whole deployment. `REVIEWER_DEMO=true` is only for an isolated demonstration deployment and should be paired with `LLM_FORCE_MOCK=true`. A demonstration account is also forced to the mock provider even if a key is configured.
