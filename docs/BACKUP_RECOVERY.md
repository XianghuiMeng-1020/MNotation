# Safe migration, backup and recovery

1. **Before any remote migration**, export the database: `npx wrangler d1 export mnotation_db --remote --output backup-$(date +%Y%m%d).sql` (or use the Time Travel bookmark: `npx wrangler d1 time-travel info mnotation_db`). Keep the file private: it contains participant data.
2. Rehearse on a copy: `npm run test:migration` applies migrations 0015/0016 to the real v1.0 schema and a fixture and proves no existing row changes. Then `npx wrangler d1 migrations apply mnotation_db_staging --env staging --remote`.
3. Apply to production: `npm run d1:migrate:remote`. The migrations only add tables, triggers and one nullable column; they do not rewrite rows.
4. **Rollback** is a restore, not a down-migration: `npx wrangler d1 time-travel restore mnotation_db --bookmark <id>` (or re-import the export into a new database and repoint `wrangler.toml`).
5. Never run destructive statements against production for testing. All automated tests use throw-away local databases and synthetic data.
6. Historical workshop records are never modified by the application or by these scripts.
