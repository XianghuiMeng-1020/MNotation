# Safe migration, backup and recovery

1. **Before any remote migration**, export the database: `npx wrangler d1 export mnotation_db --remote --output backup-$(date +%Y%m%d).sql` and record a Time Travel bookmark: `npx wrangler d1 time-travel info mnotation_db`. Keep the export private: it contains participant data (and, from 0018 on, password hashes).
2. Rehearse on a copy: `npm run test:migration` applies migrations 0015–0018 to the real v1.0 schema and a fixture and proves no existing row changes. Then `npx wrangler d1 migrations apply mnotation_db_staging --env staging --remote`.
3. Apply to production: `npm run d1:migrate:remote`. The migrations only add tables, triggers, one index and nullable columns; they do not rewrite rows.
4. **Rollback** is a restore, not a down-migration: `npx wrangler d1 time-travel restore mnotation_db --bookmark <id>` (or re-import the export into a new database and repoint `wrangler.toml`). The previous Worker version can be restored with `npx wrangler rollback` (the added columns and tables are ignored by older code).
5. Never run destructive statements against production for testing. All automated tests use throw-away local databases and synthetic data.
6. Historical workshop records are never modified by the application or by these scripts.
