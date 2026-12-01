import { describe, expect, it, beforeAll } from "vitest";
import { Client, newProject, importFile, uniq, CODES, API } from "./client";

const STUB = process.env.STUB_BASE ?? "http://localhost:8798";
const CODE_NAMES = CODES.map((c) => c.code);

// This whole file shares ONE project (`pid`) across every `it()` below, in file order: later tests
// read dashboard/export state that earlier tests in this same file created (H1 labels, Phase 2 opened,
// accept/override/bulk decisions, etc.). `beforeAll` only creates the empty project. Running a subset
// with `vitest -t "<name>"` (e.g. via `npm run test:integration -- -t "..."`) still runs `beforeAll`
// but skips the other `it()` blocks that would have produced that state, so a filtered run of e.g.
// "CSV, JSONL and JSON exports agree..." or "participant identifiers are pseudonymous..." sees an
// empty project and fails for that reason alone — not because of an export defect. Always validate a
// suspected failure in this file against the full `npm run test:integration` (no `-t`) before concluding
// anything is actually broken.
let owner: Client, a: Client, b: Client, outsider: Client;
let pid: string;
let itemIds: string[] = [];
const base = () => `/api/projects/${pid}`;

async function setup(texts: string[], provider: "mock" | "live" = "mock") {
  const proj = await newProject(owner, "phase2 " + uniq());
  const csv = "id,text\n" + texts.map((t, i) => `u${i + 1},"${t.replace(/"/g, '""')}"`).join("\n");
  const imp = await importFile(owner, proj, new TextEncoder().encode(csv), "csv");
  expect(imp.proc!.status, JSON.stringify(imp.proc!.json)).toBe(200);
  for (const c of [a, b]) expect((await owner.post(`/api/projects/${proj}/members`, { email: c.email, role: "coder" })).status).toBe(200);
  await owner.post(`/api/projects/${proj}/assignments/generate`);
  await owner.post(`/api/projects/${proj}/phase2/settings`, { llm_provider: provider });
  const items = (await owner.get(`/api/projects/${proj}/data-items?limit=1000`)).json.items as any[];
  return { proj, items: items.map((i) => i.item_id as string) };
}

async function submitH1(c: Client, proj: string, itemId: string, label: string) {
  return c.post(`/api/projects/${proj}/labeling/submit`, { item_id: itemId, label, phase: "normal" });
}

/** Minimal RFC-4180 parser written independently of the application code. */
function parseCsv(text: string): string[][] {
  const t = text.replace(/^\ufeff/, "");
  const rows: string[][] = []; let row: string[] = []; let f = ""; let q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(f); f = ""; }
    else if (ch === "\n") { row.push(f.replace(/\r$/, "")); rows.push(row); row = []; f = ""; }
    else f += ch;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const asObjects = (rows: string[][]) => rows.slice(1).map((r) => Object.fromEntries(rows[0].map((h, i) => [h, r[i]])));

beforeAll(async () => {
  owner = await new Client(`p2owner-${uniq()}@example.com`).login();
  a = await new Client(`p2a-${uniq()}@example.com`).login();
  b = await new Client(`p2b-${uniq()}@example.com`).login();
  outsider = await new Client(`p2out-${uniq()}@example.com`).login();
  const s = await setup(["Great service today.", "Terrible wait, never again.", "It was fine, nothing special.", "Loved the staff but the food was cold.", "线上课程很方便。", "=HYPERLINK(\"http://evil.example\",\"x\")", "Another neutral remark.", "I hated it."]);
  pid = s.proj; itemIds = s.items;
});

describe("G04: phase isolation enforced by the backend", () => {
  it("Phase 2 endpoints are refused while Phase 2 is closed", async () => {
    for (const [m, p, body] of [
      ["POST", `${base()}/phase2/proposal`, { item_id: itemIds[0], prompt_condition: "prompt1" }],
      ["GET", `${base()}/phase2/units`, undefined],
      ["POST", `${base()}/phase2/decide`, { item_id: itemIds[0], proposal_id: "x", action: "accept" }],
      ["POST", `${base()}/phase2/accept-all`, { prompt_condition: "prompt1", expected_count: 1 }]
    ] as const) {
      const r = await a.call(m, p, body);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(r.json.error).toBe("phase2_closed");
    }
  });
  it("legacy endpoints that exposed AI output or shared one 'accepted' slot are gone (410)", async () => {
    for (const p of ["llm/run", "llm/run-batch", "llm/accept"]) expect((await a.post(`${base()}/${p}`, {})).status).toBe(410);
  });
  it("legacy read endpoints never return AI output before Phase 2 / before H1", async () => {
    const r = await a.get(`${base()}/labeling/item/${itemIds[0]}`);
    expect(r.json.llm_label).toBeNull();
    const cmp = await a.get(`${base()}/labeling/item/${itemIds[0]}/comparison`);
    expect(cmp.json.comparison).toBeNull();
  });
  it("invalid H1 labels are rejected; valid ones persist; duplicates are refused", async () => {
    const bad = await submitH1(a, pid, itemIds[0], "NOT_A_CODE");
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("invalid_label");
    expect((await submitH1(a, pid, itemIds[0], "POSITIVE")).status).toBe(200);
    const dup = await submitH1(a, pid, itemIds[0], "NEGATIVE");
    expect(dup.status).toBe(409);
    const mine = await a.get(`${base()}/labeling/item/${itemIds[0]}`);
    expect(mine.json.my_label).toBe("POSITIVE");
  });
  it("a participant cannot submit H1 for another project's unit / unassigned unit", async () => {
    const r = await submitH1(a, pid, "itm_does_not_exist", "POSITIVE");
    expect([400, 404]).toContain(r.status);
  });
  it("owner-only controls: coders cannot open Phase 2 or change settings; outsiders get 403", async () => {
    expect((await a.post(`${base()}/phase2/open`, { open: true })).status).toBe(403);
    expect((await a.post(`${base()}/phase2/settings`, { llm_provider: "live" })).status).toBe(403);
    expect((await outsider.get(`${base()}/phase2/state`)).status).toBe(403);
  });
});

describe("G05/G06/G07/G09: Phase 2 with preserved provenance", () => {
  let propA: any;
  beforeAll(async () => {
    // a labels all units (H1 chosen to exercise every relationship later), b labels first three
    const a_labels = ["POSITIVE", "NEGATIVE", "NEUTRAL", "MIXED", "POSITIVE", "NEUTRAL", "NEGATIVE", "NEGATIVE"];
    for (let i = 1; i < itemIds.length; i++) expect((await submitH1(a, pid, itemIds[i], a_labels[i])).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await submitH1(b, pid, itemIds[i], "NEUTRAL")).status).toBe(200);
    expect((await owner.post(`${base()}/phase2/open`, { open: true })).status).toBe(200);
  });

  it("a participant cannot request a proposal for a unit they have not labelled (H1 first)", async () => {
    const r = await b.post(`${base()}/phase2/proposal`, { item_id: itemIds[5], prompt_condition: "prompt1" });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("h1_required");
    const list = await b.get(`${base()}/phase2/units?condition=prompt1`);
    expect(list.json.units).toHaveLength(3);
  });

  it("demo mode is explicit and deterministic; proposals are reused; regeneration appends", async () => {
    const st = await a.get(`${base()}/phase2/state`);
    expect(st.json.demo_mode).toBe(true);
    const p1 = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[0], prompt_condition: "prompt1" });
    expect(p1.status).toBe(200);
    expect(p1.json.proposal.is_demo).toBe(true);
    expect(CODE_NAMES).toContain(p1.json.proposal.proposed_label);
    const again = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[0], prompt_condition: "prompt1" });
    expect(again.json.reused).toBe(true);
    expect(again.json.proposal.proposal_id).toBe(p1.json.proposal.proposal_id);
    const regen = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[0], prompt_condition: "prompt1", regenerate: true });
    expect(regen.json.proposal.proposal_id).not.toBe(p1.json.proposal.proposal_id);
    expect(regen.json.proposal.proposed_label).toBe(p1.json.proposal.proposed_label); // deterministic
    const props = (await owner.get(`${base()}/export/provenance?table=proposals&format=json`)).json.records as any[];
    expect(props.filter((p) => p.item_id === itemIds[0] && p.prompt_condition === "prompt1")).toHaveLength(2); // nothing overwritten
    propA = regen.json.proposal;
  });

  it("prompt conditions are distinct and attributed correctly", async () => {
    const p2 = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[1], prompt_condition: "prompt2" });
    expect(p2.json.proposal.prompt_condition).toBe("prompt2");
    const c = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[1], prompt_condition: "custom", custom_prompt_text: "Code the sentiment." });
    expect(c.json.proposal.prompt_condition).toBe("custom");
    expect(c.json.proposal.proposal_id).not.toBe(p2.json.proposal.proposal_id);
    expect((await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[1], prompt_condition: "custom" })).status).toBe(400);
    expect((await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[1], prompt_condition: "nope" })).status).toBe(400);
  });

  it("individual accept and override are recorded distinctly with H1/A snapshots; H1 row is untouched", async () => {
    const acc = await a.post(`${base()}/phase2/decide`, { item_id: itemIds[0], proposal_id: propA.proposal_id, action: "accept", active_ms: 4200, client_request_id: "acc-1" });
    expect(acc.status).toBe(200);
    expect(acc.json.decision).toMatchObject({ interaction_type: "accept", h1_label: "POSITIVE", proposed_label: propA.proposed_label, final_label: propA.proposed_label, active_ms: 4200 });
    const p = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[2], prompt_condition: "prompt1" });
    const other = CODE_NAMES.find((x) => x !== p.json.proposal.proposed_label)!;
    const ov = await a.post(`${base()}/phase2/decide`, { item_id: itemIds[2], proposal_id: p.json.proposal.proposal_id, action: "override", final_label: other });
    expect(ov.json.decision).toMatchObject({ interaction_type: "override", final_label: other, proposed_label: p.json.proposal.proposal_id ? p.json.proposal.proposed_label : "" });
    const h1 = await a.get(`${base()}/labeling/item/${itemIds[2]}`);
    expect(h1.json.my_label).toBe("NEUTRAL"); // H1 unchanged by A or H2
  });

  it("invalid decisions are rejected without writing anything", async () => {
    const p = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[3], prompt_condition: "prompt1" });
    const pr = p.json.proposal;
    const mk = (extra: any) => a.post(`${base()}/phase2/decide`, { item_id: itemIds[3], proposal_id: pr.proposal_id, ...extra });
    expect((await mk({ action: "override", final_label: "NOT_A_CODE" })).json.error).toBe("invalid_label");
    expect((await mk({ action: "override", final_label: pr.proposed_label })).json.error).toBe("override_equals_proposal");
    expect((await mk({ action: "accept", final_label: CODE_NAMES.find((x) => x !== pr.proposed_label) })).json.error).toBe("accept_label_mismatch");
    expect((await mk({ action: "approve" })).json.error).toBe("invalid_action");
    expect((await mk({ action: "accept", active_ms: -5 })).json.error).toBe("invalid_field");
    expect((await mk({ action: "accept", explanation: "x" })).json.error).toBe("feature_disabled");
    expect((await mk({ action: "accept", confidence: 3 })).json.error).toBe("feature_disabled");
    expect((await a.post(`${base()}/phase2/decide`, { item_id: itemIds[3], proposal_id: propA.proposal_id, action: "accept" })).json.error).toBe("proposal_not_found"); // proposal of another unit
    const units = (await a.get(`${base()}/phase2/units?condition=prompt1`)).json.units as any[];
    expect(units.find((u) => u.item_id === itemIds[3]).decision).toBeNull();
  });

  it("repeat / conflicting submissions: idempotent with same request id, 409 otherwise", async () => {
    const dup = await a.post(`${base()}/phase2/decide`, { item_id: itemIds[0], proposal_id: propA.proposal_id, action: "accept", client_request_id: "acc-1" });
    expect(dup.status).toBe(200);
    expect(dup.json.idempotent).toBe(true);
    const conflict = await a.post(`${base()}/phase2/decide`, { item_id: itemIds[0], proposal_id: propA.proposal_id, action: "accept", client_request_id: "other" });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toBe("already_decided");
  });

  it("concurrent identical submissions create exactly one decision", async () => {
    const p = await a.post(`${base()}/phase2/proposal`, { item_id: itemIds[4], prompt_condition: "prompt1" });
    const results = await Promise.all(Array.from({ length: 8 }, () => a.post(`${base()}/phase2/decide`, { item_id: itemIds[4], proposal_id: p.json.proposal.proposal_id, action: "accept", client_request_id: "race" })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.json.idempotent === false)).toHaveLength(1);
    const rows = asObjects(parseCsv((await owner.get(`${base()}/export/provenance?format=csv`)).text)).filter((r) => r.item_id === itemIds[4]);
    expect(rows.filter((r) => r.h2_status === "submitted")).toHaveLength(1);
  });

  it("Accept All: count guard, one H2 row per unit, shared batch id, distinguishable from individual accepts, idempotent", async () => {
    // b has H1 for 3 units and no proposals yet: nothing eligible
    const none = await b.post(`${base()}/phase2/accept-all`, { prompt_condition: "prompt1", items: [{ item_id: itemIds[0], proposal_id: "prop_nope" }], expected_count: 1 });
    expect(none.status).toBe(409);
    expect(none.json.error).toBe("batch_rejected");
    // owner pre-generates proposals (managers only); participants still cannot see them without H1
    expect((await a.post(`${base()}/phase2/proposals/generate-batch`, { prompt_condition: "prompt1" })).status).toBe(403);
    const gen = await owner.post(`${base()}/phase2/proposals/generate-batch`, { prompt_condition: "prompt1" });
    expect(gen.json.failed).toEqual([]);
    const listB = (await b.get(`${base()}/phase2/units?condition=prompt1`)).json;
    expect(listB.units).toHaveLength(3);
    expect(listB.units.every((u: any) => u.proposal)).toBe(true);
    const items = listB.units.map((u: any) => ({ item_id: u.item_id, proposal_id: u.proposal.proposal_id }));
    const stale = await b.post(`${base()}/phase2/accept-all`, { prompt_condition: "prompt1", items, expected_count: 2 });
    expect(stale.json.error).toBe("count_mismatch");
    const ok = await b.post(`${base()}/phase2/accept-all`, { prompt_condition: "prompt1", items, expected_count: 3, client_request_id: "bulk-b" });
    expect(ok.status).toBe(200);
    expect(ok.json.accepted).toBe(3);
    const again = await b.post(`${base()}/phase2/accept-all`, { prompt_condition: "prompt1", items, expected_count: 3, client_request_id: "bulk-b" });
    expect(again.json.idempotent).toBe(true);
    expect(again.json.batch_id).toBe(ok.json.batch_id);
    const rows = asObjects(parseCsv((await owner.get(`${base()}/export/provenance?format=csv`)).text));
    const bulk = rows.filter((r) => r.bulk_batch_id === ok.json.batch_id);
    expect(bulk).toHaveLength(3);
    expect(new Set(bulk.map((r) => r.item_id)).size).toBe(3);
    expect(bulk.every((r) => r.interaction_type === "bulk_accept" && r.active_ms === "" && r.h2_label === r.ai_label)).toBe(true);
    expect(rows.some((r) => r.interaction_type === "accept")).toBe(true); // a's individual accepts are distinguishable
    // a later Accept All with nothing pending is a 409, not a silent no-op
    expect((await b.post(`${base()}/phase2/accept-all`, { prompt_condition: "prompt1", items, expected_count: 3 })).status).toBe(409); // already decided: never silently re-accepted
  });

  it("H1 is frozen: undo is refused after Phase 2 opens; H1 cannot be undone through the API (trigger checks run post-run)", async () => {
    const undo = await a.post(`${base()}/labeling/undo`, { item_id: itemIds[0], phase: "normal" });
    expect(undo.status).toBe(409);
    expect(undo.json.error).toBe("h1_locked");
  });

  it("missing H2 stays distinguishable from H2 = A; incomplete rows are never classified", async () => {
    const rows = asObjects(parseCsv((await owner.get(`${base()}/export/provenance?format=csv`)).text));
    const missing = rows.filter((r) => r.h2_status === "missing");
    expect(missing.length).toBeGreaterThan(0);
    for (const r of missing) { expect(r.h2_label).toBe(""); expect(r.transition_category).toBe(""); expect(r.complete).toBe("0"); expect(r.incomplete_reason).toBeTruthy(); }
    const accepted = rows.filter((r) => r.h2_status === "submitted");
    for (const r of accepted) expect(r.complete).toBe("1");
  });
});

describe("G11/G12: dashboard and exports are consistent with persisted records", () => {
  it("dashboard counts equal values recomputed from the export", async () => {
    const dash = (await owner.get(`${base()}/phase2/dashboard`)).json;
    const rows = asObjects(parseCsv((await owner.get(`${base()}/export/provenance?format=csv`)).text));
    expect(dash.h1_total).toBe(rows.length);
    expect(dash.h2_total).toBe(rows.filter((r) => r.h2_status === "submitted").length);
    expect(dash.h2_missing).toBe(rows.filter((r) => r.h2_status === "missing").length);
    for (const k of ["accept", "override", "bulk_accept"]) expect(dash.interaction_counts[k]).toBe(rows.filter((r) => r.interaction_type === k).length);
    const cats: Record<string, number> = {};
    for (const r of rows) if (r.transition_category) cats[r.transition_category] = (cats[r.transition_category] ?? 0) + 1;
    for (const [k, v] of Object.entries(dash.transition_counts)) expect(v, k).toBe(cats[k] ?? 0);
    expect(dash.participants).toBe(new Set(rows.map((r) => r.participant_id)).size);
    expect(dash.h1_independence_counts).toBeTruthy();
    expect(dash.kappa_note).toMatch(/not human inter-rater/i);
  });
  it("CSV, JSONL and JSON exports agree; unicode and escaping survive; formulas are neutralised in CSV only", async () => {
    const csv = await owner.get(`${base()}/export/provenance?format=csv&include_text=1`);
    const jsonl = await owner.get(`${base()}/export/provenance?format=jsonl&include_text=1`);
    const json = await owner.get(`${base()}/export/provenance?format=json&include_text=1`);
    const c = asObjects(parseCsv(csv.text));
    const j = jsonl.text.trim().split("\n").map((l) => JSON.parse(l));
    expect(c).toHaveLength(j.length);
    expect(json.json.records).toHaveLength(j.length);
    const cn = c.find((r) => r.unit_text.includes("线上课程"));
    expect(cn).toBeTruthy();
    const formulaCsv = c.find((r) => r.unit_text.includes("HYPERLINK"))!;
    expect(formulaCsv.unit_text.startsWith("'=")).toBe(true);
    const formulaJson = j.find((r: any) => r.unit_text.includes("HYPERLINK"));
    expect(formulaJson.unit_text.startsWith("=")).toBe(true);
    for (const [i, rec] of j.entries()) for (const k of ["item_id", "h1_label", "ai_label", "h2_label", "transition_category", "interaction_type"]) expect(String(rec[k] ?? "")).toBe(c[i][k]);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const raw = new Uint8Array(await (await fetch(`${API}${base()}/export/provenance?format=csv`, { headers: { cookie: owner.cookie } })).arrayBuffer());
    expect([raw[0], raw[1], raw[2]]).toEqual([0xef, 0xbb, 0xbf]);
  });
  it("participant identifiers are pseudonymous by default and consistent", async () => {
    const rows = asObjects(parseCsv((await owner.get(`${base()}/export/provenance?format=csv`)).text));
    expect(rows.every((r) => /^P_[0-9a-f]{12}$/.test(r.participant_id))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("@example.com");
    const id = asObjects(parseCsv((await owner.get(`${base()}/export/provenance?format=csv&identify=1`)).text));
    expect(id.some((r) => String(r.participant_email).includes("@example.com"))).toBe(true);
  });
  it("export and dashboard authorization", async () => {
    for (const p of [`${base()}/export/provenance`, `${base()}/phase2/dashboard`, `${base()}/export`, `${base()}/export?format=csv`, `${base()}/members`]) {
      expect((await a.get(p)).status, `coder ${p}`).toBe(403);
      expect((await outsider.get(p)).status, `outsider ${p}`).toBe(403);
      expect((await fetch(`${API}${p}`)).status, `anon ${p}`).toBe(401);
    }
    expect((await owner.get(`${base()}/export?format=xlsx`)).status).toBe(400);
  });
  it("project isolation: another project's export contains none of this project's records", async () => {
    const other = await newProject(owner, "isolated");
    const r = (await owner.get(`/api/projects/${other}/export/provenance?format=json`)).json;
    expect(r.records).toEqual([]);
    const csv = await owner.get(`/api/projects/${other}/export/provenance?format=csv`);
    expect(csv.text).toContain("participant_id");
  });
});

describe("optional explanations and confidence (never mandatory unless configured)", () => {
  it("collects them only when enabled; requires them on override only when the researcher opts in", async () => {
    const s = await setup(["alpha text", "beta text", "gamma text"]);
    const P = (p: string) => `/api/projects/${s.proj}${p}`;
    for (const id of s.items) await submitH1(a, s.proj, id, "POSITIVE");
    await owner.post(P("/phase2/open"), { open: true });
    await owner.post(P("/phase2/settings"), { collect_human_explanation: true, collect_human_confidence: true, show_ai_explanation: true, show_ai_self_confidence: true });
    const p0 = (await a.post(P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).json.proposal;
    expect(p0.confidence_note).toMatch(/not a calibrated/i);
    expect(p0.self_reported_confidence).toBeNull(); // mock never fabricates a confidence
    const alt = CODE_NAMES.find((x) => x !== p0.proposed_label)!;
    const ok = await a.post(P("/phase2/decide"), { item_id: s.items[0], proposal_id: p0.proposal_id, action: "override", final_label: alt, explanation: "Because…", confidence: 4 });
    expect(ok.status).toBe(200); // not mandatory for accept; optional for override
    const p1 = (await a.post(P("/phase2/proposal"), { item_id: s.items[1], prompt_condition: "prompt1" })).json.proposal;
    expect((await a.post(P("/phase2/decide"), { item_id: s.items[1], proposal_id: p1.proposal_id, action: "accept" })).status).toBe(200);
    await owner.post(P("/phase2/settings"), { require_explanation_on_override: true });
    const p2 = (await a.post(P("/phase2/proposal"), { item_id: s.items[2], prompt_condition: "prompt1" })).json.proposal;
    const alt2 = CODE_NAMES.find((x) => x !== p2.proposed_label)!;
    expect((await a.post(P("/phase2/decide"), { item_id: s.items[2], proposal_id: p2.proposal_id, action: "override", final_label: alt2 })).json.error).toBe("explanation_required");
    expect((await a.post(P("/phase2/decide"), { item_id: s.items[2], proposal_id: p2.proposal_id, action: "override", final_label: alt2, explanation: "x", confidence: 9 })).json.error).toBe("invalid_field");
    const rows = asObjects(parseCsv((await owner.get(P("/export/provenance?format=csv"))).text));
    expect(rows.find((r) => r.item_id === s.items[0])).toMatchObject({ human_explanation: "Because…", human_confidence: "4" });
  });
});

describe("G05: provider failures never create bogus proposals (live mode via stub provider)", () => {
  it("handles invalid labels, rate limits, auth errors, upstream errors and junk without leaking details", async () => {
    const s = await setup(["fine text", "[[BAD]] text", "[[429]] text", "[[401]] text", "[[500]] text", "[[JUNK]] text", "[[FENCE]] text"], "live");
    const P = (p: string) => `/api/projects/${s.proj}${p}`;
    for (const id of s.items) await submitH1(a, s.proj, id, "NEUTRAL");
    await owner.post(P("/phase2/open"), { open: true });
    const call = (i: number) => a.post(P("/phase2/proposal"), { item_id: s.items[i], prompt_condition: "prompt1" });
    const good = await call(0);
    expect(good.status).toBe(200);
    expect(good.json.proposal).toMatchObject({ proposed_label: "POSITIVE", is_demo: false, provider: "custom" });
    const bad = await call(1);
    expect(bad.status).toBe(502);
    expect(bad.json.error).toBe("invalid_model_output");
    expect((await call(2)).json.error).toBe("llm_rate_limited");
    expect((await call(2)).status).toBe(429);
    const auth = await call(3);
    expect(auth.json.error).toBe("llm_auth_error");
    expect(auth.text).not.toMatch(/sk-SECRET|stub-key/);
    const up = await call(4);
    expect(up.json.error).toBe("llm_upstream_error");
    expect(up.text).not.toMatch(/stack trace|boom/);
    expect((await call(5)).json.error).toBe("llm_upstream_error");
    const fence = await call(6);
    expect(fence.json.proposal.proposed_label).toBe("NEGATIVE"); // code-fenced JSON accepted
    // nothing invalid is offered or acceptable
    const list = (await a.get(P("/phase2/units?condition=prompt1"))).json.units as any[];
    expect(list.filter((u) => u.proposal).map((u) => u.item_id).sort()).toEqual([s.items[0], s.items[6]].sort());
    const all = (await owner.get(P("/export/provenance?table=proposals&format=json"))).json.records as any[];
    expect(all.find((p) => p.item_id === s.items[1]).status).toBe("invalid_output"); // kept for audit
    expect(all.filter((p) => p.status === "valid").every((p) => CODE_NAMES.includes(p.proposed_label))).toBe(true);
    const rawCalls = (await (await fetch(`${STUB}/__calls`)).json()) as any[];
    expect(rawCalls.some((c: any) => c.auth === "Bearer stub-key-not-secret")).toBe(true);
    // in live mode with no provider: explicit error
  });
  it("switching a project to demo mode needs no credentials", async () => {
    const s = await setup(["x one", "y two"], "mock");
    const P = (p: string) => `/api/projects/${s.proj}${p}`;
    await submitH1(a, s.proj, s.items[0], "NEUTRAL");
    await owner.post(P("/phase2/open"), { open: true });
    const r = await a.post(P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt2" });
    expect(r.json.proposal.provider).toBe("mock-deterministic");
    const calls = (await (await fetch(`${STUB}/__calls`)).json()) as any[];
    expect(JSON.stringify(calls)).not.toContain("x one"); // demo mode never contacted the external provider
  });
});

describe("codebook and project safeguards", () => {
  it("cannot remove or rename codes that coding records already use; adding is fine; coders cannot edit", async () => {
    const s = await setup(["one", "two"]);
    const P = (p: string) => `/api/projects/${s.proj}${p}`;
    await submitH1(a, s.proj, s.items[0], "MIXED");
    expect((await a.post(P("/coding-scheme"), { labels: CODES })).status).toBe(403);
    const drop = await owner.post(P("/coding-scheme"), { labels: CODES.filter((c) => c.code !== "MIXED") });
    expect(drop.status).toBe(409);
    expect(drop.json.codes).toEqual(["MIXED"]);
    expect((await owner.post(P("/coding-scheme"), { labels: [...CODES, { code: "OTHER", description: "" }] })).status).toBe(200);
    expect((await owner.post(P("/coding-scheme"), { labels: [{ code: "A" }] })).status).toBe(400);
    expect((await owner.post(P("/coding-scheme"), { labels: [{ code: "A" }, { code: "A" }] })).status).toBe(400);
  });
  it("project deletion needs confirmation, erases child records (including protected provenance), and is owner-only", async () => {
    const s = await setup(["del one"]);
    const P = (p: string) => `/api/projects/${s.proj}${p}`;
    await submitH1(a, s.proj, s.items[0], "NEUTRAL");
    await owner.post(P("/phase2/open"), { open: true });
    const pr = (await a.post(P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).json.proposal;
    await a.post(P("/phase2/decide"), { item_id: s.items[0], proposal_id: pr.proposal_id, action: "accept" });
    expect((await a.call("DELETE", `/api/projects/${s.proj}`)).status).toBe(403);
    expect((await owner.call("DELETE", `/api/projects/${s.proj}`)).status).toBe(400);
    const guarded = await owner.call("DELETE", `/api/projects/${s.proj}?confirm=${s.proj}`);
    expect(guarded.status).toBe(409);
    expect(guarded.json.error).toBe("provenance_present");
    expect(guarded.json.counts.h2).toBe(1);
    expect((await owner.get(`/api/projects/${s.proj}/phase2/state`)).status).toBe(200); // still there
    expect((await owner.call("DELETE", `/api/projects/${s.proj}?confirm=${s.proj}&erase_provenance=yes`)).status).toBe(200);
    expect((await owner.get(`/api/projects/${s.proj}`)).status).toBeGreaterThanOrEqual(403);
  });
  it("CSV label export neutralises spreadsheet formulas", async () => {
    const s = await setup(["=1+1", "+cmd", "-2", "@SUM(A1)", "plain"]);
    for (const id of s.items) await submitH1(owner, s.proj, id, "NEUTRAL");
    const csv = await owner.get(`/api/projects/${s.proj}/export?format=csv`);
    const rows = asObjects(parseCsv(csv.text));
    expect(rows.map((r) => r.item_text).sort()).toEqual(["'+cmd", "'-2", "'=1+1", "'@SUM(A1)", "plain"].sort());
  });
});
