#!/usr/bin/env node
/**
 * Post-deploy smoke test of a HOSTED MNotation (staging Worker or the public site), from a clean client:
 * no stored cookies, no developer configuration, synthetic data only, one isolated project that is deleted at the end.
 *
 *   node scripts/hosted-smoke.mjs --web https://mnotation.pages.dev [--api <url>] [--expect-commit <sha>] [--out report.json] [--keep]
 *   node scripts/hosted-smoke.mjs --staging --web https://staging.mnotation.pages.dev --worker https://<staging-worker> --expect-commit <sha>
 *
 *   --web            the public web app (pages are fetched from here; API calls go through its /api proxy unless --api is given)
 *   --api            call the API directly. Refused together with --staging: a direct Worker call does not prove the frontend is connected.
 *   --staging        API calls go only through --web /api. Also requires --worker and --expect-commit, and both health responses must report that commit.
 *   --worker         the staging Worker, used only for its /api/health commit. Not used for the smoke actions.
 *   --expect-commit  fail unless /api/health reports this commit (deploy.yml passes GIT_SHA to the Worker)
 *   --keep           do not delete the test project afterwards
 *
 * A deployment without REVIEWER_DEMO rejects a brand-new e-mail. Set OPERATOR_TOKEN in the environment; the script then
 * asks that deployment's operator route for a one-time activation code. The token is not printed.
 *
 * Load: 3 synthetic accounts (mnotation-smoke+<run>-…@example.org, random passwords, never printed), 15 example sentences,
 * about 40 mock-provider proposals. The demo provider is used, so no model key is needed and no provider cost arises.
 * The accounts themselves remain (there is no account-deletion endpoint); they own nothing once the project is deleted.
 * Exit 0 = all checks passed, 1 = at least one failed.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const WEB = (arg("--web") ?? "").replace(/\/$/, "");
const staging = process.argv.includes("--staging");
const workerArg = (arg("--worker") ?? "").replace(/\/$/, "");
const expectCommit = arg("--expect-commit");
if (!WEB || (staging && (arg("--api") || !workerArg || !expectCommit))) {
  console.error("usage: node scripts/hosted-smoke.mjs --web <url> [--api <url>] [--expect-commit <sha>] [--out report.json] [--keep]");
  console.error("       node scripts/hosted-smoke.mjs --staging --web <staging-pages-url> --worker <staging-worker-url> --expect-commit <sha>");
  if (staging && arg("--api")) console.error("--staging refuses --api: the smoke must use the frontend's same-origin /api proxy");
  process.exit(2);
}
const API = (staging ? WEB : (arg("--api") ?? WEB)).replace(/\/$/, "");
const outFile = arg("--out");
const keep = process.argv.includes("--keep");
// through the site's own proxy the API sees the site as Origin, like a browser; direct --api calls are a non-browser client
const ORIGIN = arg("--api") ? {} : { origin: WEB };
const run = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const PY = resolve(dirname(fileURLToPath(import.meta.url)), "reconstruct_provenance.py");

const checks = [];
const check = (step, name, ok, detail = "") => {
  checks.push({ step, name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${step}] ${name}${detail ? `  (${detail})` : ""}`);
  return !!ok;
};

class Account {
  constructor(role) { this.email = `mnotation-smoke+${run}-${role}@example.org`; this.password = randomBytes(18).toString("base64url"); this.cookie = ""; }
  async call(method, path, body) {
    const r = await fetch(`${API}${path}`, { method, headers: { "content-type": "application/json", ...ORIGIN, ...(this.cookie ? { cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* csv / jsonl */ }
    return { status: r.status, json, text };
  }
  get(p) { return this.call("GET", p); }
  post(p, b = {}) { return this.call("POST", p, b); }
  async login() {
    const send = (token) => fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", ...ORIGIN }, body: JSON.stringify({ email: this.email, password: this.password, ...(token ? { activation_token: token } : {}) }) });
    let r = await send();
    if (r.status === 401) {
      const body = await r.json().catch(() => null);
      const operator = process.env.OPERATOR_TOKEN;
      if (body?.error === "activation_required" && operator) {
        const issued = await fetch(`${API}/api/operator/activations`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${operator}`, ...ORIGIN }, body: JSON.stringify({ email: this.email, purpose: "activate" }) });
        const j = await issued.json().catch(() => null);
        if (!issued.ok || !j?.activation_token) return issued.status;
        r = await send(j.activation_token);
      } else {
        return r.status;
      }
    }
    this.cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
    return r.status;
  }
}

const report = { started_at: new Date().toISOString(), web: WEB, api: API, expected_commit: expectCommit ?? null, run, checks };
const owner = new Account("owner"), coderA = new Account("a"), coderB = new Account("b");
let pid = null;
try {
  // 1. open the application (fresh client)
  const home = await fetch(`${WEB}/`);
  const html = await home.text();
  check(1, "web app loads", home.ok && html.includes('id="root"'), `HTTP ${home.status}`);
  // pages are lazy-loaded chunks: follow the chunk names the entry script references
  const queue = [...html.matchAll(/src="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  const seen = new Set();
  let bundle = "";
  while (queue.length && seen.size < 300) {
    const a = queue.shift();
    if (seen.has(a)) continue;
    seen.add(a);
    const js = await (await fetch(`${WEB}/${a}`)).text();
    bundle += js;
    for (const m of js.matchAll(/assets\/[\w.-]+\.js/g)) if (!seen.has(m[0])) queue.push(m[0]);
  }
  check(1, "deployed web build has the password sign-in and the activation-code field", bundle.includes("login-password") && bundle.includes("login-activation"), `${seen.size} script(s)`);
  const health = await (await fetch(`${API}/api/health`)).json().catch(() => ({}));
  check(1, "API healthy", health.status === "ok");
  if (expectCommit && !staging) check(1, "API reports the expected commit", health.commit && expectCommit.startsWith(health.commit.slice(0, 7)) && health.commit.startsWith(expectCommit.slice(0, 7)), `reported ${health.commit ?? "none"}`);
  if (staging) {
    const direct = await (await fetch(`${workerArg}/api/health`)).json().catch(() => ({}));
    const same = health.commit && direct.commit === health.commit && expectCommit.startsWith(health.commit.slice(0, 7)) && health.commit.startsWith(expectCommit.slice(0, 7));
    check(1, "staging frontend proxy and staging Worker both report the expected commit", same, `proxy ${health.commit ?? "none"}, worker ${direct.commit ?? "none"}`);
    const v1 = await fetch(`${API}/api/session/start`, { method: "POST", headers: { "content-type": "application/json", ...ORIGIN }, body: "{}" });
    check(1, "staging does not forward the historical V1 backend", v1.status === 410, `HTTP ${v1.status}`);
  }
  const forged = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ email: owner.email })).toString("base64url")}.`;
  const fr = await fetch(`${API}/api/auth/me`, { headers: { "cf-access-jwt-assertion": forged, ...ORIGIN } });
  check(1, "a forged Cloudflare Access header is not an identity", fr.status === 401, `HTTP ${fr.status}`);

  // 2. create a project (sign-in sets the password for a new demonstration account, or uses an operator code; a wrong password is then refused)
  check(2, "owner first sign-in", (await owner.login()) === 200 && owner.cookie);
  const wrong = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", ...ORIGIN }, body: JSON.stringify({ email: owner.email, password: "definitely-not-it-123" }) });
  check(2, "wrong password refused", wrong.status === 401, `HTTP ${wrong.status}`);
  const codebook = await (await fetch(`${WEB}/examples/codebook_example.json`)).json();
  const cp = await owner.post("/api/projects", { name: `hosted smoke ${run} (synthetic, safe to delete)`, data_type: "sentence", coding_scheme: codebook });
  pid = cp.json?.project_id;
  check(2, "project created", cp.status === 200 && pid, `HTTP ${cp.status}`);
  const base = `/api/projects/${pid}`;
  const intruder = { email: `mnotation-smoke+${run}-intruder@example.org`, role: "admin" };
  const csrf = await fetch(`${API}${base}/members`, { method: "POST", headers: { "content-type": "application/json", origin: "https://attacker.example", cookie: owner.cookie }, body: JSON.stringify(intruder) });
  const formPost = await fetch(`${API}${base}/members`, { method: "POST", headers: { "content-type": "text/plain", cookie: owner.cookie }, body: JSON.stringify(intruder) });
  const members = (await owner.get(`${base}/members`)).json?.members ?? [];
  check(2, "cross-site writes with the owner's cookie are refused", csrf.status === 403 && formPost.status === 415 && !members.some((m) => m.email === intruder.email), `foreign origin ${csrf.status}, text/plain ${formPost.status}, ${members.length} member(s)`);

  // 3. import the published example dataset
  const csv = await (await fetch(`${WEB}/examples/sentence_example.csv`)).text();
  const up = await owner.post(`${base}/datasets/upload`, { filename: "sentence_example.csv", file_format: "csv", content_base64: Buffer.from(csv).toString("base64") });
  const conf = await owner.post(`${base}/datasets/${up.json?.dataset_id}/configure`, { mode: "row_per_item" });
  const proc = await owner.post(`${base}/datasets/${up.json?.dataset_id}/process`);
  const items = (await owner.get(`${base}/data-items?limit=100`)).json?.items ?? [];
  check(3, "example CSV imported (15 units)", up.status === 200 && conf.status === 200 && proc.status === 200 && items.length === 15, `upload ${up.status}, process ${proc.status}, ${items.length} units`);

  // 4. codebook
  const scheme = await owner.get(`${base}/coding-scheme`);
  const codes = (scheme.json?.labels ?? []).map((c) => c.code);
  check(4, "codebook stored", codebook.every((c) => codes.includes(c.code)), codes.join(","));

  // 5. demonstration mode
  check(5, "demo provider selected", (await owner.post(`${base}/phase2/settings`, { llm_provider: "mock" })).status === 200);

  // 6. session: invite two coders, assign units
  for (const c of [coderA, coderB]) check(6, `coder ${c === coderA ? "A" : "B"} invited`, (await owner.post(`${base}/members`, { email: c.email, role: "coder" })).status === 200);
  check(6, "assignments generated", (await owner.post(`${base}/assignments/generate`)).status === 200);

  // 7. participants join (each signs in on this deployment's allowed path)
  for (const c of [coderA, coderB]) check(7, `coder ${c === coderA ? "A" : "B"} signs in`, (await c.login()) === 200 && c.cookie);

  // 8. Phase 1, with the AI hidden
  const LABELS = codebook.map((c) => c.code);
  const ids = items.map((i) => i.item_id);
  const h1 = (who, i) => LABELS[(i + (who === coderA ? 0 : 1)) % LABELS.length];
  const early = await coderA.post(`${base}/phase2/proposal`, { item_id: ids[0], prompt_condition: "prompt1" });
  check(8, "AI proposals refused before Phase 2", early.status === 403, `HTTP ${early.status}`);
  for (const c of [coderA, coderB]) {
    let ok = 0;
    for (let i = 0; i < ids.length; i++) if ((await c.post(`${base}/labeling/submit`, { item_id: ids[i], label: h1(c, i), phase: "normal" })).status === 200) ok++;
    check(8, `coder ${c === coderA ? "A" : "B"} submitted 15 H1 labels`, ok === ids.length, `${ok}`);
  }
  const bad = await coderA.post(`${base}/labeling/submit`, { item_id: ids[0], label: "NOT_A_CODE", phase: "normal" });
  check(8, "label outside the codebook rejected", bad.status >= 400 && bad.status < 500, `HTTP ${bad.status}`);

  // 9. open Phase 2
  check(9, "Phase 2 opened", (await owner.post(`${base}/phase2/open`, { open: true })).status === 200);

  // 10. proposals
  const props = new Map();
  for (const c of [coderA, coderB]) {
    const mine = [];
    for (const id of ids) {
      const r = await c.post(`${base}/phase2/proposal`, { item_id: id, prompt_condition: "prompt1" });
      if (r.status === 200 && LABELS.includes(r.json?.proposal?.proposed_label)) mine.push({ item_id: id, proposal_id: r.json.proposal.proposal_id, label: r.json.proposal.proposed_label, is_demo: r.json.proposal.is_demo });
    }
    props.set(c, mine);
    check(10, `coder ${c === coderA ? "A" : "B"}: 15 valid demo proposals`, mine.length === ids.length && mine.every((p) => p.is_demo === true), `${mine.length}`);
  }

  // 11-12. individual accept / override, then Accept All on the rest (A: 3 accept, 3 override, 9 bulk; B: 15 bulk)
  const pa = props.get(coderA);
  let acc = 0, ovr = 0;
  for (const p of pa.slice(0, 3)) if ((await coderA.post(`${base}/phase2/decide`, { item_id: p.item_id, proposal_id: p.proposal_id, action: "accept" })).status === 200) acc++;
  for (const p of pa.slice(3, 6)) {
    const other = LABELS.find((l) => l !== p.label);
    if ((await coderA.post(`${base}/phase2/decide`, { item_id: p.item_id, proposal_id: p.proposal_id, action: "override", final_label: other })).status === 200) ovr++;
  }
  check(11, "individual accepts and overrides recorded", acc === 3 && ovr === 3, `${acc} accept, ${ovr} override`);
  const restA = pa.slice(6).map((p) => ({ item_id: p.item_id, proposal_id: p.proposal_id }));
  const stale = await coderA.post(`${base}/phase2/accept-all`, { prompt_condition: "prompt1", items: restA, expected_count: restA.length + 1 });
  check(12, "Accept All refuses a batch that does not match what the user confirmed", stale.status === 409, `HTTP ${stale.status}`);
  const bulkA = await coderA.post(`${base}/phase2/accept-all`, { prompt_condition: "prompt1", items: restA, expected_count: restA.length, client_request_id: `smoke-${run}-a` });
  const pb = props.get(coderB).map((p) => ({ item_id: p.item_id, proposal_id: p.proposal_id }));
  const bulkB = await coderB.post(`${base}/phase2/accept-all`, { prompt_condition: "prompt1", items: pb, expected_count: pb.length, client_request_id: `smoke-${run}-b` });
  check(12, "Accept All applied to exactly the confirmed units", bulkA.status === 200 && bulkB.status === 200, `A ${bulkA.status}, B ${bulkB.status}`);

  // 14. exports (fetched before the dashboard comparison so both read the same records)
  const dir = mkdtempSync(join(tmpdir(), "mnotation-hosted-"));
  const files = {};
  for (const [table, format] of [["units", "jsonl"], ["units", "csv"], ["units", "json"], ["proposals", "csv"], ["proposals", "jsonl"], ["legacy", "csv"], ["reannotations", "csv"]]) {
    const r = await owner.get(`${base}/export/provenance?format=${format}&table=${table}`);
    const f = join(dir, `${table}.${format}`);
    writeFileSync(f, r.text);
    files[`${table}.${format}`] = f;
    check(14, `export ${table} as ${format}`, r.status === 200, `HTTP ${r.status}, ${r.text.length} bytes`);
  }
  const forbidden = await coderA.get(`${base}/export/provenance?format=csv&table=units`);
  check(14, "coders cannot export", forbidden.status === 403, `HTTP ${forbidden.status}`);
  const units = readFileSync(files["units.jsonl"], "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check(14, "units export: one complete record per coder and unit", units.length === 30 && units.every((u) => u.h2_status === "submitted"), `${units.length} rows`);
  const counts = units.reduce((m, u) => ((m[u.interaction_type] = (m[u.interaction_type] ?? 0) + 1), m), {});
  check(14, "interaction types distinguish single from bulk", counts.accept === 3 && counts.override === 3 && counts.bulk_accept === 24, JSON.stringify(counts));
  check(14, "no e-mail addresses in the default export", !readFileSync(files["units.csv"], "utf8").includes("@example.org"));

  // 15. independent reconstruction (Python) and 13. dashboard consistency
  const summaryFile = join(dir, "summary.json");
  let summary = null;
  try {
    execFileSync("python3", [PY, "--export", files["units.jsonl"], "--summary-out", summaryFile], { stdio: "pipe" });
    summary = JSON.parse(readFileSync(summaryFile, "utf8"));
  } catch (e) { check(15, "Python reconstruction ran", false, String(e.stderr ?? e.message).slice(0, 300)); }
  if (summary) {
    check(15, "Python reconstruction: no mismatch with the exported transitions", summary.mismatches.length === 0 && summary.summary.complete === 30, `${summary.mismatches.length} mismatches, ${summary.summary.complete} complete`);
    const dash = (await owner.get(`${base}/phase2/dashboard`)).json ?? {};
    const same = Object.entries(summary.summary.transition_counts).every(([k, v]) => dash.transition_counts?.[k] === v);
    check(13, "dashboard transition counts equal the independent recomputation", same, JSON.stringify(dash.transition_counts ?? {}));
    const kOk = (py, js) => (py === null ? js === null : Math.abs(py - js) < 1e-9);
    check(13, "dashboard κ equals the independent recomputation", kOk(summary.summary.kappa_h1_vs_ai, dash.h1_vs_ai?.kappa) && kOk(summary.summary.kappa_h2_vs_ai, dash.h2_vs_ai?.kappa));
    report.reconstruction = summary.summary;
  }
} catch (err) {
  check("-", "smoke run completed without an exception", false, String(err?.message ?? err));
} finally {
  if (pid && !keep) {
    const del = await owner.call("DELETE", `/api/projects/${pid}`, { confirm: pid, erase_provenance: "yes" });
    const after = await owner.get(`/api/projects/${pid}`);
    check(16, "test project deleted", del.status === 200 && after.status >= 400, `delete ${del.status}, then ${after.status}`);
  }
}
report.project_id = pid;
report.finished_at = new Date().toISOString();
report.passed = checks.filter((c) => c.ok).length;
report.failed = checks.filter((c) => !c.ok).length;
if (outFile) writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n");
console.log(`\n${report.passed} passed, ${report.failed} failed`);
process.exit(report.failed ? 1 : 0);
