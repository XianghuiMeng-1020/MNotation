#!/usr/bin/env node
/**
 * Minimal smoke test against a REAL language-model provider (Qwen-Plus via DashScope, OpenAI-compatible mode),
 * through the real application path: local Worker + fresh local D1 -> Phase 1 -> Phase 2 proposal -> H2 -> export.
 *
 *   QWEN_API_KEY=... node scripts/live-provider-smoke.mjs [--out report.json]
 *   (optional) QWEN_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1         # China (Beijing) DashScope endpoint
 *   (optional) QWEN_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1   # international DashScope endpoint
 *   Use the endpoint for the region that issued the key. The default in the Worker is the China endpoint.
 *
 * Synthetic text only. About 5 successful model calls (zero-shot, few-shot, custom, essay in document scope) plus one call
 * with a deliberately invalid key to check failure handling. The key is passed to the Worker through a temporary
 * env file (mode 600, deleted on exit), never on the command line, and is never printed or written to the report.
 * Without QWEN_API_KEY the script prints what is missing and exits 2 (= BLOCKED, not FAIL).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outIdx = process.argv.indexOf("--out");
const outFile = outIdx > 0 ? process.argv[outIdx + 1] : null;
const key = process.env.QWEN_API_KEY;
if (!key) {
  console.error("BLOCKED: QWEN_API_KEY is not set. Put a DashScope key for qwen-plus in the environment of this process (a shell variable or a local secret store). Do not paste it into chat or a document.\n  QWEN_API_KEY=<key> node scripts/live-provider-smoke.mjs --out live-smoke.json\n  China keys: QWEN_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1\n  International keys: QWEN_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1");
  process.exit(2);
}

const PORT = Number(process.env.SMOKE_PORT ?? 8796);
const API = `http://localhost:${PORT}`;
const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };
const redact = (s) => String(s).split(key).join("<redacted>");

async function startWorker(apiKey) {
  const dir = mkdtempSync(join(tmpdir(), "mnotation-live-"));
  const envFile = join(dir, "smoke.env");
  const lines = [`AUTH_COOKIE_SECRET=live-smoke-${Date.now()}`, "ALLOWED_ORIGINS=http://localhost:5173", "OPERATOR_TOKEN=live-smoke-operator", `QWEN_API_KEY=${apiKey}`];
  if (process.env.QWEN_BASE_URL) lines.push(`QWEN_BASE_URL=${process.env.QWEN_BASE_URL}`);
  writeFileSync(envFile, lines.join("\n") + "\n", { mode: 0o600 });
  const m = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "mnotation_db", "--local", "--persist-to", join(dir, "state")], { stdio: "ignore", env: { ...process.env, CI: "1" } });
  if (m.status !== 0) throw new Error("migrations failed");
  const dev = spawn("npx", ["wrangler", "dev", "--local", "--port", String(PORT), "--persist-to", join(dir, "state"), "--env-file", envFile], { stdio: "ignore", detached: true });
  const stop = () => { try { process.kill(-dev.pid, "SIGTERM"); } catch { /* gone */ } spawnSync("sleep", ["1"]); try { process.kill(-dev.pid, "SIGKILL"); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); };
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${API}/api/health`)).ok) return stop; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  stop();
  throw new Error("worker did not start");
}

let cookie = "";
async function call(method, path, body) {
  const r = await fetch(`${API}${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
const post = (p, b = {}) => call("POST", p, b);
const get = (p) => call("GET", p);
async function login() {
  const issued = await fetch(`${API}/api/operator/activations`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer live-smoke-operator" }, body: JSON.stringify({ email: "live-smoke@example.org", purpose: "activate" }) });
  const issuedBody = await issued.json().catch(() => null);
  if (!issued.ok || !issuedBody?.activation_token) throw new Error(`activation ${issued.status}`);
  const r = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "live-smoke@example.org", password: "live-smoke-password", activation_token: issuedBody.activation_token }) });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  if (!r.ok) throw new Error(`login ${r.status}`);
}
async function exportRecords(pid, table) {
  const r = await get(`/api/projects/${pid}/export/provenance?format=json&table=${table}`);
  if (r.status !== 200 || !Array.isArray(r.json?.records)) throw new Error(`export ${table}: HTTP ${r.status}, no records array`);
  return r.json.records;
}
const LABELS = ["POSITIVE", "NEGATIVE", "NEUTRAL"];
async function project(name, file, format, mode) {
  const pid = (await post("/api/projects", { name, data_type: mode.startsWith("essay") ? "document" : "sentence", coding_scheme: LABELS.map((code) => ({ code, description: "" })) })).json.project_id;
  const up = await post(`/api/projects/${pid}/datasets/upload`, { filename: `smoke.${format}`, file_format: format, content_base64: Buffer.from(file).toString("base64") });
  await post(`/api/projects/${pid}/datasets/${up.json.dataset_id}/configure`, { mode });
  await post(`/api/projects/${pid}/datasets/${up.json.dataset_id}/process`);
  await post(`/api/projects/${pid}/assignments/generate`);
  const items = (await get(`/api/projects/${pid}/data-items?limit=50`)).json.items;
  for (const it of items) await post(`/api/projects/${pid}/labeling/submit`, { item_id: it.item_id, label: "NEUTRAL", phase: "normal" });
  await post(`/api/projects/${pid}/phase2/settings`, { llm_provider: "live" });
  await post(`/api/projects/${pid}/phase2/open`, { open: true });
  return { pid, items };
}

const report = { started_at: new Date().toISOString(), provider_expected: "qwen", model_expected: "qwen-plus", base_url: process.env.QWEN_BASE_URL ? "QWEN_BASE_URL (custom)" : "default DashScope compatible-mode", checks };
let stop = null;
try {
  // ---- 1. valid key: zero-shot, few-shot, custom, H2, export
  stop = await startWorker(key);
  await login();
  const csv = 'id,text\nu1,"The new library hours made studying much easier for me."\nu2,"The cafeteria food was cold again and nobody fixed it."\nu3,"The meeting is scheduled for Tuesday at ten."';
  const s = await project("live smoke sentences", csv, "csv", "row_per_item");
  await post(`/api/projects/${s.pid}/prompts`, { prompt1: "Classify the sentiment of the text.", prompt2: "Classify the sentiment of the text. Use the examples." });
  await post(`/api/projects/${s.pid}/few-shot`, { examples: [{ item_id: s.items[0].item_id, example_label: "POSITIVE" }, { item_id: s.items[1].item_id, example_label: "NEGATIVE" }] });
  const props = {};
  for (const [cond, idx, extra] of [["prompt1", 0, {}], ["prompt2", 1, {}], ["custom", 2, { custom_prompt_text: "Decide whether the text expresses a positive, negative or neutral attitude." }]]) {
    const r = await post(`/api/projects/${s.pid}/phase2/proposal`, { item_id: s.items[idx].item_id, prompt_condition: cond, ...extra });
    const p = r.json?.proposal;
    props[cond] = p;
    check(`${cond}: HTTP 200 and a valid codebook label`, r.status === 200 && LABELS.includes(p?.proposed_label), `status ${r.status}, label ${p?.proposed_label ?? r.json?.error}`);
    check(`${cond}: provider/model recorded`, p?.provider === "qwen" && p?.model === "qwen-plus" && p?.is_demo === false, `${p?.provider}/${p?.model}`);
    check(`${cond}: prompt condition attributed`, p?.prompt_condition === cond);
  }
  if (props.prompt1) check("H2 accept bound to the real proposal", (await post(`/api/projects/${s.pid}/phase2/decide`, { item_id: s.items[0].item_id, proposal_id: props.prompt1.proposal_id, action: "accept" })).status === 200);
  if (props.prompt2) {
    const other = LABELS.find((l) => l !== props.prompt2.proposed_label);
    check("H2 override bound to the real proposal", (await post(`/api/projects/${s.pid}/phase2/decide`, { item_id: s.items[1].item_id, proposal_id: props.prompt2.proposal_id, action: "override", final_label: other })).status === 200);
  }
  const rows = await exportRecords(s.pid, "units");
  const decided = rows.filter((r) => r.h2_status === "submitted");
  check("export: decided rows carry provider, model, condition, interaction", decided.length === 2 && decided.every((r) => r.provider === "qwen" && r.model === "qwen-plus" && ["prompt1", "prompt2"].includes(r.prompt_condition) && ["accept", "override"].includes(r.interaction_type)), `${decided.length} decided`);
  const prows = await exportRecords(s.pid, "proposals");
  check("export: proposals table lists the three conditions with valid status", ["prompt1", "prompt2", "custom"].every((c) => prows.some((r) => r.prompt_condition === c && r.status === "valid")), `${prows.length} proposals`);

  // ---- 2. essay in document scope
  const essay = "# Smoke essay\nI started the course feeling unsure. The first weeks were confusing.\n\nBy the end I enjoyed the projects a lot.";
  const e = await project("live smoke essay", essay, "txt", "essay_sentences");
  const target = e.items[e.items.length - 1];
  const ep = await post(`/api/projects/${e.pid}/phase2/proposal`, { item_id: target.item_id, prompt_condition: "prompt1" });
  check("essay (document scope): valid label and context_scope=document", ep.status === 200 && LABELS.includes(ep.json?.proposal?.proposed_label) && ep.json?.proposal?.context_scope === "document", `status ${ep.status}, scope ${ep.json?.proposal?.context_scope}`);
  stop(); stop = null;

  // ---- 3. invalid key: readable error, nothing stored, key not leaked
  stop = await startWorker("sk-invalid-live-smoke-0000");
  await login();
  const bad = await project("live smoke bad key", 'id,text\nb1,"Synthetic sentence."', "csv", "row_per_item");
  const br = await post(`/api/projects/${bad.pid}/phase2/proposal`, { item_id: bad.items[0].item_id, prompt_condition: "prompt1" });
  check("invalid key: llm_auth_error, no stack trace, no key in body", br.status === 502 && br.json?.error === "llm_auth_error" && !/sk-invalid|stack|at\s+\w+\s\(/.test(br.text), `status ${br.status}, error ${br.json?.error}`);
  check("invalid key: no proposal row stored", (await exportRecords(bad.pid, "proposals")).length === 0);
} catch (err) {
  check("smoke run completed without an exception", false, redact(err?.message ?? err));
} finally {
  if (stop) stop();
}
report.finished_at = new Date().toISOString();
report.passed = checks.filter((c) => c.ok).length;
report.failed = checks.filter((c) => !c.ok).length;
const text = redact(JSON.stringify(report, null, 2));
if (outFile) writeFileSync(outFile, text + "\n");
console.log(`\n${report.passed} passed, ${report.failed} failed`);
process.exit(report.failed ? 1 : 0);
