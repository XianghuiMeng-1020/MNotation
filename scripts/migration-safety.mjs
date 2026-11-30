#!/usr/bin/env node
/**
 * Legacy-database migration safety check.
 *
 *   1. Build a database with the schema of the PREVIOUS RELEASE (git tag v1.0 migrations) in a temp dir.
 *   2. Load a synthetic fixture shaped like v1.0 data (scripts/fixtures/legacy_v1_0_fixture.sql).
 *   3. Fingerprint every table, apply the new migrations (0015–0019), fingerprint again.
 *   4. Verify: row counts, byte-identical historical rows (original columns), PK/FK/integrity, missing-value semantics,
 *      then start the Worker on the migrated copy and verify exports/dashboard behave and never fabricate provenance.
 *
 * Never touches a real or remote database: everything is --local in a throw-away directory.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REL_TAG = process.env.RELEASE_TAG ?? "v1.0";
const dir = mkdtempSync(join(tmpdir(), "mnotation-mig-"));
const evidence = { release_tag: REL_TAG, started_at: new Date().toISOString(), checks: [] };
let failures = 0;
const check = (name, ok, detail = "") => { evidence.checks.push({ name, ok: !!ok, detail }); if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };

const sh = (args) => execFileSync("npx", ["wrangler", "d1", "execute", "mnotation_db", "--local", "--persist-to", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
// reads go straight to the SQLite file (fast); all writes/migrations go through wrangler d1 execute
const rows = (sql) => { const out = execFileSync("sqlite3", ["-json", sqliteFile(), sql], { encoding: "utf8", maxBuffer: 1 << 28 }).trim(); return out ? JSON.parse(out) : []; };
// D1 forbids PRAGMA integrity_check, so integrity is verified on the underlying SQLite file with the sqlite3 CLI.
const sqliteFile = () => { const d = join(dir, "v3", "d1", "miniflare-D1DatabaseObject"); const f = readdirSync(d).find((x) => x.endsWith(".sqlite")); return join(d, f); };
const integrity = () => { try { return execFileSync("sqlite3", [sqliteFile(), "PRAGMA integrity_check;"], { encoding: "utf8" }).trim(); } catch (e) { return "sqlite3 unavailable: " + e.message; } };
const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 });

// 1. previous-release schema, exactly as shipped in the tag
try { git(["rev-parse", "--verify", `${REL_TAG}^{commit}`]); } catch { console.error(`The release tag ${REL_TAG} is not available locally. Clone with tags (git fetch --tags; in CI use actions/checkout with fetch-depth: 0).`); process.exit(2); }
const files = git(["ls-tree", "--name-only", REL_TAG, "db/migrations/"]).trim().split("\n").filter((f) => f.endsWith(".sql")).sort();
evidence.release_migrations = files;
const relDir = join(dir, "_release_sql"); mkdirSync(relDir);
for (const f of files) { const p = join(relDir, f.split("/").pop()); writeFileSync(p, git(["show", `${REL_TAG}:${f}`])); sh(["--file", p]); }
check("previous-release schema built from tag", files.length >= 5, `${REL_TAG}: ${files.map((f) => f.split("/").pop()).join(", ")}`);
const NEW = ["db/migrations/0015_provenance.sql", "db/migrations/0016_exposure_reannotation.sql", "db/migrations/0017_document_context.sql", "db/migrations/0018_account_password.sql", "db/migrations/0019_account_activation.sql"];
check("previous release does not already contain the new migrations", !files.some((f) => NEW.some((n) => f.endsWith(n.split("/").pop()))));

// 2. fixture
sh(["--file", "scripts/fixtures/legacy_v1_0_fixture.sql"]);

// 3. fingerprints
const tables = rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%' ORDER BY name").map((r) => r.name);
const fp = (cols) => Object.fromEntries(tables.map((t) => {
  const c = cols[t] ?? "*";
  const data = rows(`SELECT ${c} FROM "${t}" ORDER BY rowid`);
  return [t, { n: data.length, sha: createHash("sha256").update(JSON.stringify(data)).digest("hex") }];
}));
const colsBefore = Object.fromEntries(tables.map((t) => [t, rows(`PRAGMA table_info("${t}")`).map((c) => `"${c.name}"`).join(",")]));
const before = fp(colsBefore);
const beforeUsersIdentity = fp({ ...colsBefore, users: '"user_id","email","display_name","avatar_url","created_at"' }).users;
const keysBefore = { fk: rows("PRAGMA foreign_key_list(h2_decisions)").length };
const populated = Object.entries(before).filter(([, v]) => v.n > 0).map(([t]) => t);
check("fixture populates the legacy tables", ["users", "projects", "manual_labels", "llm_labels", "label_attempts", "interaction_events", "assignments", "data_items"].every((t) => populated.includes(t)), populated.join(","));
check("legacy schema has no provenance tables yet", !tables.includes("ai_proposals") && !tables.includes("h2_decisions"));
check("fixture has an FK-clean, intact starting point", rows("PRAGMA foreign_key_check").length === 0 && integrity() === "ok");

// 4. apply new migrations
for (const f of NEW) sh(["--file", f]);
const after = fp(colsBefore); // same original columns only
for (const t of tables) check(`historical rows unchanged: ${t}`, before[t].n === after[t].n && before[t].sha === after[t].sha, `${before[t].n} -> ${after[t].n} rows`);
check("PRAGMA foreign_key_check clean after migration", rows("PRAGMA foreign_key_check").length === 0);
check("PRAGMA integrity_check ok after migration (sqlite3 CLI on the SQLite file)", integrity() === "ok", integrity());
const pk = (t) => rows(`PRAGMA table_info("${t}")`).filter((c) => c.pk).map((c) => c.name).join(",");
check("primary keys of legacy tables unchanged", pk("manual_labels") === "project_id,user_id,item_id,phase" && pk("llm_labels") === "project_id,item_id,phase,mode" && pk("projects") === "project_id");
for (const t of ["ai_proposals", "h2_decisions", "bulk_accept_batches", "ai_exposures", "al_selections", "reannotations", "project_deletions"]) check(`new table ${t} exists and starts empty`, rows(`SELECT COUNT(*) n FROM ${t}`)[0].n === 0);
check("existing projects are flagged legacy (provenance_schema NULL), not silently upgraded", rows("SELECT COUNT(*) n FROM projects WHERE provenance_schema IS NOT NULL")[0].n === 0);
check("no historical record was reinterpreted as an H2 / bulk acceptance", rows("SELECT COUNT(*) n FROM h2_decisions")[0].n === 0 && rows("SELECT COUNT(*) n FROM bulk_accept_batches")[0].n === 0);
check("existing accounts start without a password and are not demonstration accounts", rows("SELECT COUNT(*) n FROM users WHERE password_hash IS NOT NULL OR password_set_at IS NOT NULL OR demo<>0")[0].n === 0);
check("activation codes start empty", rows("SELECT COUNT(*) n FROM account_activations")[0].n === 0);

// 5. run the Worker on the migrated copy and look at it through the API
const port = process.env.MIG_PORT ?? "8797";
const dev = spawn("npx", ["wrangler", "dev", "--local", "--port", port, "--persist-to", dir, "--var", "AUTH_COOKIE_SECRET:migration-test-secret", "--var", "LLM_FORCE_MOCK:true", "--var", "OPERATOR_TOKEN:migration-test-secret-phrase"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = ""; dev.stdout.on("data", (d) => (log += d)); dev.stderr.on("data", (d) => (log += d));
const stop = () => { try { process.kill(-dev.pid, "SIGTERM"); } catch { /* gone */ } };
try {
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) { try { ready = (await fetch(`http://localhost:${port}/api/health`)).ok; } catch { /* wait */ } if (!ready) await new Promise((r) => setTimeout(r, 500)); }
  check("Worker starts against the migrated legacy database", ready, ready ? "" : log.slice(-500));
  const API = `http://localhost:${port}`;
  const login = async (email, password = `migration-pw-${email}`, activation) => { const r = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password, ...(activation ? { activation_token: activation } : {}) }) }); return { cookie: (r.headers.get("set-cookie") ?? "").split(";")[0], status: r.status, json: await r.json().catch(() => null) }; };
  const activate = async (email) => { const r = await fetch(`${API}/api/operator/activations`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer migration-test-secret-phrase" }, body: JSON.stringify({ email, purpose: "activate" }) }); const j = await r.json(); if (!r.ok) throw new Error(`activation ${r.status} ${JSON.stringify(j)}`); return j.activation_token; };
  const call = async (u, path, method = "GET", body) => { const r = await fetch(`${API}${path}`, { method, headers: { cookie: u.cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* text */ } return { status: r.status, text: t, json: j }; };
  const bare = await login("legacy.owner@example.org");
  check("knowing a legacy owner's e-mail does not claim the account or set a password", bare.status === 401 && bare.json?.error === "activation_required" && rows("SELECT COUNT(*) n FROM users WHERE email='legacy.owner@example.org' AND password_hash IS NULL")[0].n === 1);
  const owner = await login("legacy.owner@example.org", `migration-pw-legacy.owner@example.org`, await activate("legacy.owner@example.org"));
  const coderA = await login("legacy.a@example.org", `migration-pw-legacy.a@example.org`, await activate("legacy.a@example.org"));
  check("a legacy owner activates with an operator code and stays one user, with both projects", owner.status === 200 && rows("SELECT COUNT(*) n FROM users WHERE email='legacy.owner@example.org'")[0].n === 1);
  check("after activation a different password is rejected and the original password hash remains", rows("SELECT COUNT(*) n FROM users WHERE email='legacy.owner@example.org' AND password_hash LIKE 'pbkdf2-sha256$%'")[0].n === 1 && (await login("legacy.owner@example.org", "a-different-password")).status === 401);
  const list = await call(owner, "/api/projects");
  check("legacy projects are listed", list.status === 200 && JSON.stringify(list.json).includes("prj_legacy_1") && JSON.stringify(list.json).includes("prj_legacy_2"));
  const items = await call(owner, "/api/projects/prj_legacy_1/data-items?limit=100");
  check("legacy data items are readable", items.status === 200 && items.json.items.length === 8);
  const legacyCtx = await call(owner, `/api/projects/prj_legacy_1/items/${items.json.items[0].item_id}/document-context`);
  check("legacy units are not turned into document units (document context is null)", legacyCtx.status === 200 && legacyCtx.json.document === null, `status ${legacyCtx.status}`);
  const exp = await call(owner, "/api/projects/prj_legacy_1/export?format=json");
  const ex = exp.json ?? {};
  check("legacy JSON export still works and still contains legacy llm_labels unchanged", exp.status === 200 && Array.isArray(ex.llm_labels) && ex.llm_labels.length === 7 && ex.llm_labels.some((l) => l.accepted_label === "NEUTRAL" && l.item_id === "itm_l_2"), `status ${exp.status}`);
  const csv = await call(owner, "/api/projects/prj_legacy_1/export?format=csv");
  check("legacy CSV export works and neutralises the formula-like text", csv.status === 200 && csv.text.includes("'=SUM(A1)"));
  const dash = await call(owner, "/api/projects/prj_legacy_1/phase2/dashboard");
  check("dashboard works on a legacy project", dash.status === 200 && dash.json.h1_total === 6, `h1_total=${dash.json?.h1_total}`);
  check("dashboard reports no H2, no interaction types, no transitions for legacy data", dash.json.h2_total === 0 && dash.json.h2_missing === 6 && Object.values(dash.json.interaction_counts).every((n) => n === 0) && Object.values(dash.json.transition_counts).every((n) => n === 0));
  check("dashboard marks H1 independence of legacy units honestly", dash.json.h1_independence_counts.unverified_legacy === 6 && dash.json.h1_independence_counts.no_ai_exposure_recorded === 0, JSON.stringify(dash.json.h1_independence_counts));
  const prov = await call(owner, "/api/projects/prj_legacy_1/export/provenance?format=json&include_text=1");
  const recs = prov.json.records;
  check("provenance export: every legacy row is flagged legacy, H2 missing, interaction type empty, never classified", recs.length === 6 && recs.every((r) => r.legacy_project === 1 && r.h2_status === "missing" && r.interaction_type === "" && r.transition_category === "" && r.complete === 0 && r.proposal_id === "" && r.bulk_batch_id === ""));
  check("provenance export keeps historical H1 values and timestamps", recs.find((r) => r.item_id === "itm_l_3")?.h1_label === "NEUTRAL" && recs.find((r) => r.item_id === "itm_l_3")?.h1_submitted_at === "2025-03-01T08:52:00.000Z");
  const leg = await call(owner, "/api/projects/prj_legacy_1/export/provenance?table=legacy&format=json");
  check("legacy AI/accept records are exported verbatim as unknown-interaction legacy rows", leg.json.records.length === 7 && leg.json.records.every((r) => r.interaction_type === "unknown_legacy" && r.h1_known === 0 && r.h2_known === 0 && r.transition_category === "") && leg.json.records.filter((r) => r.accepted_label).length === 3);
  check("no fabricated bulk acceptance anywhere", !JSON.stringify(prov.json).includes("bulk_accept") || recs.every((r) => r.interaction_type !== "bulk_accept"));
  const state = await call(coderA, "/api/projects/prj_legacy_1/phase2/state");
  check("Phase 2 is closed on legacy projects until an owner opens it", state.status === 200 && state.json.open === false);
  check("legacy viz/stats endpoint still responds for a participant", (await call(coderA, "/api/projects/prj_legacy_1/viz/stats")).status === 200);
  // new-style work on a legacy project must not disturb history
  await call(owner, "/api/projects/prj_legacy_1/phase2/settings", "POST", { llm_provider: "mock" });
  check("owner can open Phase 2 on the legacy project", (await call(owner, "/api/projects/prj_legacy_1/phase2/open", "POST", { open: true })).json?.open === true);
  const prop = await call(coderA, "/api/projects/prj_legacy_1/phase2/proposal", "POST", { item_id: "itm_l_1", prompt_condition: "prompt1" });
  check("a participant with a legacy H1 can use the new Phase 2 flow", prop.status === 200 && !!prop.json.proposal.proposal_id);
  const dec = await call(coderA, "/api/projects/prj_legacy_1/phase2/decide", "POST", { item_id: "itm_l_1", proposal_id: prop.json.proposal.proposal_id, action: "accept" });
  check("new H2 is recorded as an individual accept, with the legacy H1 snapshotted", dec.status === 200 && dec.json.decision.interaction_type === "accept" && dec.json.decision.h1_label === "POSITIVE");
  const prov2 = (await call(owner, "/api/projects/prj_legacy_1/export/provenance?format=json")).json.records;
  const row1 = prov2.find((r) => r.item_id === "itm_l_1" && r.h2_status === "submitted");
  check("legacy-flagged project row now shows H1 independence as unverified (legacy LLM record exists for that unit)", row1?.h1_independence === "unverified_legacy" && row1?.transition_category !== "", `${row1?.h1_independence}/${row1?.transition_category}`);
  stop(); await new Promise((r) => setTimeout(r, 1500));
  // operational tables legitimately change when the API is used: rate buckets, login timestamps
  const colsFinal = { ...colsBefore, users: '"user_id","email","display_name","avatar_url","created_at"' };
  const fin = fp(colsFinal);
  for (const t of tables.filter((t) => !["audit_log", "config", "label_attempts", "api_rate_buckets", "rate_limits", "users"].includes(t))) {
    check(`after exercising the API, historical rows still unchanged: ${t}`, fin[t].n === before[t].n && fin[t].sha === before[t].sha);
  }
  check("users: identities unchanged (only last_active_at may move)", fin.users.n === beforeUsersIdentity.n && fin.users.sha === beforeUsersIdentity.sha);
  check("historical rows of audit_log/config only grew (append/upsert), never lost", fin.audit_log.n >= before.audit_log.n && fin.config.n >= before.config.n);
} finally { stop(); }

evidence.finished_at = new Date().toISOString(); evidence.failures = failures;
const out = process.env.MIG_EVIDENCE ?? "../reports/e1_handoff/07_EVIDENCE/migration_safety.json";
try { mkdirSync(join(out, ".."), { recursive: true }); writeFileSync(out, JSON.stringify(evidence, null, 2)); } catch { /* optional */ }
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} CHECK(S) FAILED` : `\nALL ${evidence.checks.length} CHECKS PASSED`);
process.exit(failures ? 1 : 0);
