#!/usr/bin/env node
/**
 * Reproducible full-context demonstration (software functionality only, NOT a human-subjects study).
 *
 *   node scripts/full-context-demo.mjs [--out-dir full-context-demo-output]
 *
 * Starts a local Worker on a fresh database, then for the essay example (essay_sentences: each sentence is a unit, coded
 * with the whole essay shown) and the dialogue example (dialogue_turns):
 *   codebook → import → H1 from FIXTURES for two fixture coders → Phase 2 with the deterministic DEMO provider in document
 *   scope → H2 from FIXTURES (accept / change label / Accept All) → exports → independent Python reconstruction (histories,
 *   transitions, κ, essay rebuilt from doc_id + unit_index_in_doc) → disagreement diagnostics → dashboard cross-check.
 * Every label in demo/full-context/fixtures.json was written by the developers to exercise the software; none is an observed
 * human decision, and the AI labels come from the mock provider (is_demo=1), not from a model.
 * Exit 0 = all checks passed.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const OUT = resolve(arg("--out-dir") ?? "full-context-demo-output");
const PORT = Number(process.env.DEMO_PORT ?? 8795);
const API = `http://localhost:${PORT}`;
const FIX = JSON.parse(readFileSync(join(ROOT, "demo/full-context/fixtures.json"), "utf8"));
const EX = (f) => readFileSync(join(ROOT, "apps/web/public/examples", f));

const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); return !!ok; };

function startWorker() {
  const dir = mkdtempSync(join(tmpdir(), "mnotation-demo-"));
  const m = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "mnotation_db", "--local", "--persist-to", dir], { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  if (m.status !== 0) throw new Error("migrations failed");
  const dev = spawn("npx", ["wrangler", "dev", "--local", "--port", String(PORT), "--persist-to", dir, "--var", "AUTH_COOKIE_SECRET:full-context-demo", "--var", "LLM_FORCE_MOCK:true", "--var", "REVIEWER_DEMO:true"], { cwd: ROOT, stdio: "ignore", detached: true });
  return { dir, stop: () => { try { process.kill(-dev.pid, "SIGTERM"); } catch { /* gone */ } spawnSync("sleep", ["1"]); try { process.kill(-dev.pid, "SIGKILL"); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); } };
}

class Account {
  constructor(email) { this.email = email; this.cookie = ""; }
  async call(method, path, body) {
    const r = await fetch(`${API}${path}`, { method, headers: { "content-type": "application/json", cookie: this.cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* csv/jsonl */ }
    if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 200)}`);
    return { status: r.status, json, text };
  }
  get(p) { return this.call("GET", p); }
  post(p, b = {}) { return this.call("POST", p, b); }
  async login() { const r = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: this.email, password: "full-context-demo-password" }) }); if (!r.ok) throw new Error(`login ${r.status}`); this.cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]; return this; }
}

const kappa = (pairs) => {
  const n = pairs.length;
  if (!n) return null;
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const cats = [...new Set(pairs.flat())];
  const pe = cats.reduce((s, c) => s + (pairs.filter(([a]) => a === c).length / n) * (pairs.filter(([, b]) => b === c).length / n), 0);
  return pe === 1 ? null : (po - pe) / (1 - pe);
};

async function runCase(owner, coders, spec) {
  const pid = (await owner.post("/api/projects", { name: `full-context demo: ${spec.name}`, data_type: spec.mode.startsWith("essay") ? "document" : "sentence", coding_scheme: spec.codebook ?? FIX.codebook })).json.project_id;
  const base = `/api/projects/${pid}`;
  const up = await owner.post(`${base}/datasets/upload`, { filename: spec.file, file_format: spec.format, content_base64: EX(spec.file).toString("base64") });
  await owner.post(`${base}/datasets/${up.json.dataset_id}/configure`, { mode: spec.mode });
  await owner.post(`${base}/datasets/${up.json.dataset_id}/process`);
  for (const c of coders) await owner.post(`${base}/members`, { email: c.email, role: "coder" });
  await owner.post(`${base}/assignments/generate`);
  await owner.post(`${base}/phase2/settings`, { llm_provider: "mock", llm_context_scope: "document", show_ai_explanation: true });
  const items = (await owner.get(`${base}/data-items?limit=1000`)).json.items;
  const fx = items.map((it) => ({ it, f: spec.units.find((u) => String(it.content_text ?? it.text ?? "").trim().startsWith(u.starts_with)) }));
  const missing = fx.filter((x) => !x.f);
  if (!check(`${spec.name}: every imported unit has a fixture (${items.length} units)`, !missing.length && items.length === spec.units.length, missing.map((x) => JSON.stringify(String(x.it.content_text ?? x.it.text).slice(0, 40))).join(" | "))) return null;

  if (spec.mode.startsWith("essay")) {
    const ctx = (await coders[0].get(`${base}/items/${items[3].item_id}/document-context`)).json;
    const doc = ctx?.document ?? ctx;
    check(`${spec.name}: a coder sees the whole essay with the unit marked`, doc?.units?.length === items.length && doc?.target_item_id === items[3].item_id, `${doc?.units?.length ?? "?"} units in context, target ${doc?.target_index}`);
  }
  for (const [ci, c] of coders.entries()) for (const { it, f } of fx) await c.post(`${base}/labeling/submit`, { item_id: it.item_id, label: f.h1[ci], phase: "normal" });
  await owner.post(`${base}/phase2/open`, { open: true });
  for (const [ci, c] of coders.entries()) {
    const bulk = [];
    for (const { it, f } of fx) {
      const p = (await c.post(`${base}/phase2/proposal`, { item_id: it.item_id, prompt_condition: "prompt1" })).json.proposal;
      const want = f.h2[ci];
      if (want === "BULK") bulk.push({ item_id: it.item_id, proposal_id: p.proposal_id });
      else if (want === p.proposed_label) await c.post(`${base}/phase2/decide`, { item_id: it.item_id, proposal_id: p.proposal_id, action: "accept" });
      else await c.post(`${base}/phase2/decide`, { item_id: it.item_id, proposal_id: p.proposal_id, action: "override", final_label: want });
    }
    if (bulk.length) await c.post(`${base}/phase2/accept-all`, { prompt_condition: "prompt1", items: bulk, expected_count: bulk.length, client_request_id: `demo-${spec.name}-${ci}` });
  }

  const dir = join(OUT, spec.name);
  mkdirSync(dir, { recursive: true });
  for (const [table, format] of [["units", "jsonl"], ["units", "csv"], ["proposals", "csv"]]) writeFileSync(join(dir, `${table}.${format}`), (await owner.get(`${base}/export/provenance?format=${format}&table=${table}&include_text=1`)).text);
  execFileSync("python3", [join(ROOT, "scripts/reconstruct_provenance.py"), "--export", join(dir, "units.jsonl"), "--summary-out", join(dir, "reconstruction_summary.json"), "--documents-out", join(dir, "documents_rebuilt.json")], { stdio: "pipe" });
  const sum = JSON.parse(readFileSync(join(dir, "reconstruction_summary.json"), "utf8"));
  check(`${spec.name}: independent Python reconstruction matches the export`, sum.mismatches.length === 0 && sum.summary.complete === items.length * coders.length, `${sum.mismatches.length} mismatches, ${sum.summary.complete} complete histories`);
  const dash = (await owner.get(`${base}/phase2/dashboard`)).json;
  check(`${spec.name}: dashboard transition counts equal the recomputation`, Object.entries(sum.summary.transition_counts).every(([k, v]) => dash.transition_counts?.[k] === v));

  const rows = readFileSync(join(dir, "units.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check(`${spec.name}: every row is flagged as demo output, context scope ${spec.expected_context_scope}`, rows.every((r) => Number(r.is_demo) === 1 && r.context_scope === spec.expected_context_scope), [...new Set(rows.map((r) => `${r.is_demo}/${r.context_scope}`))].join(","));
  if (spec.mode.startsWith("essay")) {
    const docs = JSON.parse(readFileSync(join(dir, "documents_rebuilt.json"), "utf8"));
    const rebuilt = Object.values(docs)[0]?.map((u) => (typeof u === "string" ? u : u.text ?? "")).join(" ").replace(/\s+/g, " ").trim();
    const original = EX(spec.file).toString("utf8").replace(/\s+/g, " ").trim();
    check(`${spec.name}: the essay rebuilt from the export equals the original text`, rebuilt === original, `${rebuilt?.length ?? 0} vs ${original.length} chars`);
  }
  // disagreement diagnostics, computed from the exported file only
  // exports are pseudonymised per project; name the two pseudonyms after the fixture coder whose H1 sequence they carry
  const pseudo = [...new Set(rows.map((r) => r.participant_id))];
  const h1Seq = (pid) => rows.filter((r) => r.participant_id === pid).sort((a, b) => Number(a.item_order) - Number(b.item_order)).map((r) => r.h1_label).join();
  const name = Object.fromEntries(pseudo.map((p) => [p, `fixture_coder_${[0, 1].find((ci) => fx.map((x) => x.f.h1[ci]).join() === h1Seq(p)) + 1}`]));
  const parts = Object.values(name).sort();
  const byUnit = new Map();
  for (const r of rows) { if (!byUnit.has(r.item_id)) byUnit.set(r.item_id, { order: Number(r.item_order), text: r.unit_text, ai: r.ai_label, rows: {} }); byUnit.get(r.item_id).rows[name[r.participant_id]] = r; }
  const units = [...byUnit.values()].sort((a, b) => a.order - b.order);
  const h1pairs = units.map((u) => [u.rows[parts[0]].h1_label, u.rows[parts[1]].h1_label]);
  const h2pairs = units.map((u) => [u.rows[parts[0]].h2_label, u.rows[parts[1]].h2_label]);
  const diag = {
    note: "Fixture coders and demo-provider labels: functional demonstration only, not evidence about human or model behaviour.",
    units: units.length, participants: parts,
    fixture_coder_agreement: { h1_percent: h1pairs.filter(([a, b]) => a === b).length / units.length, h1_kappa: kappa(h1pairs), h2_percent: h2pairs.filter(([a, b]) => a === b).length / units.length, h2_kappa: kappa(h2pairs) },
    human_ai_agreement_kappa: { h1_vs_ai: sum.summary.kappa_h1_vs_ai, h2_vs_ai: sum.summary.kappa_h2_vs_ai, label: "human–AI agreement, not inter-rater reliability" },
    transition_counts: sum.summary.transition_counts, interaction_counts: sum.summary.interaction_counts,
    disagreements: units.filter((u) => new Set([u.ai, ...parts.map((p) => u.rows[p].h1_label)]).size > 1).map((u) => ({ order: u.order, text: u.text, ai: u.ai, ...Object.fromEntries(parts.map((p) => [p, { h1: u.rows[p].h1_label, h2: u.rows[p].h2_label, interaction: u.rows[p].interaction_type, transition: u.rows[p].transition_category }])) }))
  };
  writeFileSync(join(dir, "disagreement_diagnostics.json"), JSON.stringify(diag, null, 2) + "\n");
  return diag;
}

mkdirSync(OUT, { recursive: true });
let w = null;
try {
  w = startWorker();
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`${API}/api/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }
  const owner = await new Account("demo-researcher@example.org").login();
  const coders = [await new Account("fixture-coder-1@example.org").login(), await new Account("fixture-coder-2@example.org").login()];
  const out = {};
  for (const spec of FIX.cases) out[spec.name] = await runCase(owner, coders, spec);
  writeFileSync(join(OUT, "summary.json"), JSON.stringify({ generated_at: new Date().toISOString(), synthetic: true, checks, cases: out }, null, 2) + "\n");
} catch (e) {
  check("demo completed without an exception", false, String(e?.message ?? e));
} finally {
  w?.stop();
}
const failed = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - failed} passed, ${failed} failed → ${OUT}`);
process.exit(failed ? 1 : 0);
