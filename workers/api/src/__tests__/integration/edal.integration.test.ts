import { describe, expect, it, beforeAll } from "vitest";
import { Client, newProject, importFile, uniq, CODES } from "./client";

let owner: Client, a: Client, b: Client, out: Client;
let proj: string; let items: string[] = [];
const P = (p: string) => `/api/projects/${proj}${p}`;
const TEXTS = Array.from({ length: 40 }, (_, i) => [`The ${["service", "food", "price", "staff", "location"][i % 5]} was ${["great", "awful", "okay", "mixed"][i % 4]} number ${i}`][0]);

beforeAll(async () => {
  owner = await new Client(`al-owner-${uniq()}@example.com`).login();
  a = await new Client(`al-a-${uniq()}@example.com`).login();
  b = await new Client(`al-b-${uniq()}@example.com`).login();
  out = await new Client(`al-out-${uniq()}@example.com`).login();
  proj = await newProject(owner, "edal " + uniq());
  const csv = "id,text\n" + TEXTS.map((t, i) => `u${i + 1},"${t}"`).join("\n");
  expect((await importFile(owner, proj, new TextEncoder().encode(csv), "csv")).proc!.status).toBe(200);
  for (const m of [a, b]) await owner.post(P("/members"), { email: m.email, role: "coder" });
  await owner.post(P("/assignments/generate"));
  await owner.post(P("/phase2/settings"), { llm_provider: "mock" });
  items = ((await owner.get(P("/data-items?limit=1000"))).json.items as any[]).map((i) => i.item_id);
});

const PARAMS = { candidate_k: 30, top_h: 15, sample_n: 3, active_m: 6, temperature: 0.7, seed: 123 };

describe("ED-AL selection (demonstration provider)", () => {
  let run1: any;
  it("is manager-only and validates parameters strictly", async () => {
    expect((await a.post(P("/al/run"), PARAMS)).status).toBe(403);
    expect((await out.post(P("/al/run"), PARAMS)).status).toBe(403);
    expect((await a.get(P("/al/scores"))).status).toBe(403);
    for (const [bad, field] of [[{ ...PARAMS, active_m: 99 }, "active_m"], [{ ...PARAMS, sample_n: 0 }, "sample_n"], [{ ...PARAMS, temperature: 9 }, "temperature"]] as const) {
      const r = await owner.post(P("/al/run"), bad);
      expect(r.status).toBe(400);
      expect(r.json.field).toBe(field);
    }
  });
  it("runs to completion, selects exactly M units from the top-H by entropy, and flags demo mode", async () => {
    run1 = (await owner.post(P("/al/run"), PARAMS)).json;
    expect(run1.status).toBe("done");
    expect(run1.demo_mode).toBe(true);
    const st = (await owner.get(P(`/al/status?run_id=${run1.run_id}`))).json;
    expect(st).toMatchObject({ status: "done", selected: 6, progress: { scored: 30, total: 30 } });
    const sc = (await owner.get(P(`/al/scores?run_id=${run1.run_id}`))).json.scores as any[];
    expect(sc).toHaveLength(30);
    const sel = sc.filter((s) => s.selected);
    expect(sel).toHaveLength(6);
    expect(sc.filter((s) => s.in_top_h)).toHaveLength(15);
    expect(sel.every((s) => s.in_top_h)).toBe(true);
    // top-H are really the 15 highest entropies
    const sorted = [...sc].sort((x, y) => y.entropy - x.entropy);
    const cutoff = sorted[14].entropy;
    expect(sc.filter((s) => s.in_top_h).every((s) => s.entropy >= cutoff)).toBe(true);
    // entropy is recomputable from the stored samples: independent recomputation
    for (const s of sc) {
      const n = s.sampled_labels.length;
      const freq: Record<string, number> = {};
      for (const l of s.sampled_labels) freq[l] = (freq[l] ?? 0) + 1;
      const H = Object.values(freq).reduce((acc, c) => acc - (c / n) * Math.log2(c / n), 0);
      expect(s.entropy).toBeCloseTo(Number((H / Math.log2(4)).toFixed(6)), 6);
      expect(s.sampled_labels).toHaveLength(3);
    }
    expect(sel.map((s) => s.selection_rank).sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it("same seed and data reproduce the same selection; a different seed changes the candidates", async () => {
    const again = (await owner.post(P("/al/run"), PARAMS)).json;
    const pick = async (id: string) => ((await owner.get(P(`/al/scores?run_id=${id}`))).json.scores as any[]).filter((s) => s.selected).sort((x, y) => x.selection_rank - y.selection_rank).map((s) => s.item_id);
    expect(await pick(again.run_id)).toEqual(await pick(run1.run_id));
    const other = (await owner.post(P("/al/run"), { ...PARAMS, seed: 124 })).json;
    expect(await pick(other.run_id)).not.toEqual(await pick(run1.run_id));
  });
  it("small projects: candidate pool shrinks gracefully; a one-unit project is refused", async () => {
    const tiny = await newProject(owner, "tiny");
    const r0 = await owner.post(`/api/projects/${tiny}/al/run`, PARAMS);
    expect(r0.json.error).toBe("too_few_units");
    const csv = "id,text\n" + ["alpha one", "beta two", "gamma three"].map((t, i) => `u${i},"${t}"`).join("\n");
    await importFile(owner, tiny, new TextEncoder().encode(csv), "csv");
    const r = await owner.post(`/api/projects/${tiny}/al/run`, { ...PARAMS, candidate_k: 10, top_h: 5, active_m: 3 });
    expect(r.json.status).toBe("done");
    const sc = (await owner.get(`/api/projects/${tiny}/al/scores`)).json.scores as any[];
    expect(sc).toHaveLength(3);
    expect(sc.filter((s) => s.selected)).toHaveLength(3);
  });
  it("live mode without a working provider fails explicitly and fabricates no scores", async () => {
    const live = await newProject(owner, "live-al");
    const csv = "id,text\n" + ["[[401]] one", "[[401]] two", "[[401]] three"].map((t, i) => `u${i},"${t}"`).join("\n");
    await importFile(owner, live, new TextEncoder().encode(csv), "csv");
    await owner.post(`/api/projects/${live}/phase2/settings`, { llm_provider: "live" });
    const r = await owner.post(`/api/projects/${live}/al/run`, { ...PARAMS, candidate_k: 10, top_h: 5, active_m: 2 });
    expect(r.status).toBe(502);
    expect(r.json.error).toBe("llm_auth_error");
    expect(r.text).not.toMatch(/stub-key|sk-/);
    expect((await owner.get(`/api/projects/${live}/al/scores`)).json.scores).toEqual([]);
    expect((await owner.post(`/api/projects/${live}/al/run-step`, { run_id: r.json.run_id })).json.status).toBe("failed");
  });
  it("live mode (stub provider): batched stepping completes and failed samples are excluded, not counted as a label", async () => {
    const live = await newProject(owner, "live-al2");
    const texts = ["fine one", "[[500]] flaky", "fine two", "fine three", "fine four", "fine five", "fine six", "fine seven"];
    const csv = "id,text\n" + texts.map((t, i) => `u${i},"${t}"`).join("\n");
    await importFile(owner, live, new TextEncoder().encode(csv), "csv");
    await owner.post(`/api/projects/${live}/phase2/settings`, { llm_provider: "live" });
    let r = (await owner.post(`/api/projects/${live}/al/run`, { candidate_k: 10, top_h: 6, sample_n: 2, active_m: 3, temperature: 0.7, seed: 1 })).json;
    expect(r.status).toBe("running");
    for (let i = 0; i < 10 && r.status === "running"; i++) r = (await owner.post(`/api/projects/${live}/al/run-step`, { run_id: r.run_id })).json;
    expect(r.status).toBe("done");
    const st = (await owner.get(`/api/projects/${live}/al/status?run_id=${r.run_id}`)).json;
    expect(st.failed_samples).toBe(2);
    expect(st.warnings).toContain("llm_upstream_error");
    const flaky = ((await owner.get(`/api/projects/${live}/al/scores?run_id=${r.run_id}`)).json.scores as any[]).find((s) => s.text.includes("flaky"));
    expect(flaky.sampled_labels).toEqual([]);
    expect(flaky.entropy).toBe(0);
  });
});

describe("re-annotation (separate from H1/A/H2)", () => {
  let runId: string; let selected: string[] = [];
  it("is closed until a manager publishes a round", async () => {
    expect((await a.get(P("/reannotation/units"))).json.error).toBe("reannotation_not_open");
    expect((await a.post(P("/reannotation/submit"), { item_id: items[0], label: "POSITIVE" })).json.error).toBe("reannotation_not_open");
    expect((await a.post(P("/al/publish"), {})).status).toBe(403);
    expect((await owner.post(`/api/projects/${proj}/al/publish`, { run_id: "al_missing" })).status).toBe(409);
  });
  it("publishing exposes only the selected units, with no AI information", async () => {
    runId = ((await owner.get(P("/al/status?run_id=" + ""))).json.run_id) ?? "";
    const scores = (await owner.get(P("/al/scores"))).json;
    runId = scores.run_id;
    selected = scores.scores.filter((s: any) => s.selected).map((s: any) => s.item_id);
    const pub = await owner.post(P("/al/ensure-assignments"), {});
    expect(pub.json).toMatchObject({ ok: true, run_id: runId, selected: 6 });
    const list = await a.get(P("/reannotation/units"));
    expect(list.json.units.map((u: any) => u.item_id).sort()).toEqual([...selected].sort());
    expect(list.text).not.toMatch(/entropy|proposed_label|sampled|prop_/);
    expect(list.json.units.every((u: any) => u.kind === "first_annotation" && u.available)).toBe(true);
  });
  it("records labels, validates input, refuses edits, and is idempotent", async () => {
    const u = selected[0];
    expect((await a.post(P("/reannotation/submit"), { item_id: u, label: "NOT_A_CODE" })).json.error).toBe("invalid_label");
    expect((await a.post(P("/reannotation/submit"), { item_id: items.find((i) => !selected.includes(i)), label: "POSITIVE" })).json.error).toBe("unit_not_selected");
    expect((await a.post(P("/reannotation/submit"), { item_id: u, label: "POSITIVE", active_ms: -1 })).json.error).toBe("invalid_field");
    expect((await a.post(P("/reannotation/submit"), { item_id: u, label: "POSITIVE", run_id: "al_old" })).json.error).toBe("stale_run");
    expect((await out.post(P("/reannotation/submit"), { item_id: u, label: "POSITIVE" })).status).toBe(403);
    const ok = await a.post(P("/reannotation/submit"), { item_id: u, label: "POSITIVE", note: "n", client_request_id: "r1" });
    expect(ok.json).toMatchObject({ ok: true, idempotent: false, kind: "first_annotation" });
    expect((await a.post(P("/reannotation/submit"), { item_id: u, label: "POSITIVE", client_request_id: "r1" })).json.idempotent).toBe(true);
    expect((await a.post(P("/reannotation/submit"), { item_id: u, label: "NEGATIVE", client_request_id: "r1" })).json.error).toBe("idempotency_conflict");
    expect((await a.post(P("/reannotation/submit"), { item_id: u, label: "NEGATIVE" })).json.error).toBe("already_reannotated");
    const mine = (await a.get(P("/reannotation/units"))).json.units.find((x: any) => x.item_id === u);
    expect(mine.my_label).toBe("POSITIVE");
    const bList = (await b.get(P("/reannotation/units"))).json.units.find((x: any) => x.item_id === u);
    expect(bList.my_label).toBeNull(); // participants never see each other's labels
  });
  it("a unit the participant already coded can be re-annotated only after its review (H2) is done; H1/A/H2 stay untouched", async () => {
    const u = selected[1];
    await owner.post(P("/phase2/open"), { open: true });
    expect((await b.post(P("/labeling/submit"), { item_id: u, label: "MIXED", phase: "normal" })).status).toBe(200);
    expect((await b.get(P("/reannotation/units"))).json.units.find((x: any) => x.item_id === u)).toMatchObject({ kind: "revisit", available: false, blocked_reason: "finish_review_first" });
    expect((await b.post(P("/reannotation/submit"), { item_id: u, label: "NEUTRAL" })).json.error).toBe("finish_review_first");
    const prop = (await b.post(P("/phase2/proposal"), { item_id: u, prompt_condition: "prompt1" })).json.proposal;
    const alt = CODES.map((c) => c.code).find((c) => c !== prop.proposed_label)!;
    await b.post(P("/phase2/decide"), { item_id: u, proposal_id: prop.proposal_id, action: "override", final_label: alt });
    const r = await b.post(P("/reannotation/submit"), { item_id: u, label: "NEUTRAL" });
    expect(r.json.kind).toBe("revisit");
    const rows = (await owner.get(P("/export/provenance?table=reannotations&format=json"))).json.records as any[];
    const mine = rows.find((x) => x.item_id === u)!;
    expect(mine).toMatchObject({ kind: "revisit", prior_h1_label: "MIXED", prior_h2_label: alt, label: "NEUTRAL" });
    expect(mine.participant_id).toMatch(/^P_[0-9a-f]{12}$/);
    const prov = (await owner.get(P("/export/provenance?format=json"))).json.records as any[];
    expect(prov.find((x) => x.item_id === u)).toMatchObject({ h1_label: "MIXED", h2_label: alt }); // untouched by re-annotation
  });
  it("manager results summarise label counts per selected unit; deprecated stubs are real endpoints now", async () => {
    const res = (await owner.get(P("/al/results"))).json;
    expect(res.units).toHaveLength(6);
    expect(res.units.reduce((n: number, u: any) => n + u.n_reannotations, 0)).toBe(2);
    expect((await a.get(P("/al/results"))).status).toBe(403);
    expect((await owner.get(P("/al/status?run_id=al_nope"))).status).toBe(404);
  });
});
