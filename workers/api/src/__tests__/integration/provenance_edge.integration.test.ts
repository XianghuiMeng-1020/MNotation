import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { devRuntime, Client, newProject, importFile, uniq, CODES } from "./client";

const STUB = process.env.STUB_BASE ?? "http://localhost:8798";
const CODE_NAMES = CODES.map((c) => c.code);

let owner: Client, a: Client, b: Client, c3: Client;

function parseCsv(text: string): string[][] {
  const t = text.replace(/^\ufeff/, "");
  const rows: string[][] = []; let row: string[] = []; let f = ""; let q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { row.push(f); f = ""; }
    else if (ch === "\n") { row.push(f.replace(/\r$/, "")); rows.push(row); row = []; f = ""; } else f += ch;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const objs = (rows: string[][]) => rows.slice(1).map((r) => Object.fromEntries(rows[0].map((h, i) => [h, r[i]])));

async function mk(texts: string[], provider: "mock" | "live" = "mock", members: Client[] = [a, b]) {
  const proj = await newProject(owner, "edge " + uniq());
  const csv = "id,text\n" + texts.map((t, i) => `u${i + 1},"${t.replace(/"/g, '""')}"`).join("\n");
  const imp = await importFile(owner, proj, new TextEncoder().encode(csv), "csv");
  expect(imp.proc!.status).toBe(200);
  for (const m of members) await owner.post(`/api/projects/${proj}/members`, { email: m.email, role: "coder" });
  await owner.post(`/api/projects/${proj}/assignments/generate`);
  await owner.post(`/api/projects/${proj}/phase2/settings`, { llm_provider: provider });
  const items = ((await owner.get(`/api/projects/${proj}/data-items?limit=1000`)).json.items as any[]).map((i) => i.item_id as string);
  const P = (p: string) => `/api/projects/${proj}${p}`;
  const h1 = (cl: Client, item: string, label: string) => cl.post(P("/labeling/submit"), { item_id: item, label, phase: "normal" });
  const prov = async () => objs(parseCsv((await owner.get(P("/export/provenance?format=csv"))).text));
  const props = async () => ((await owner.get(P("/export/provenance?table=proposals&format=json"))).json.records as any[]);
  return { proj, items, P, h1, prov, props };
}

beforeAll(async () => {
  owner = await new Client(`ed-owner-${uniq()}@example.com`).login();
  a = await new Client(`ed-a-${uniq()}@example.com`).login();
  b = await new Client(`ed-b-${uniq()}@example.com`).login();
  c3 = await new Client(`ed-c-${uniq()}@example.com`).login();
});

describe("3.1 pre-exposure independence", () => {
  it("no endpoint leaks AI output to a participant who has not submitted H1 (even when proposals already exist)", async () => {
    const s = await mk(["one text", "two text", "three text", "four text"]);
    await owner.post(s.P("/phase2/open"), { open: true });
    await owner.post(s.P("/phase2/proposals/generate-batch"), { prompt_condition: "prompt1" });
    await owner.post(s.P("/phase2/proposals/generate-batch"), { prompt_condition: "prompt2" });
    const ids = (await s.props()).map((p) => p.proposal_id as string);
    expect(ids.length).toBe(8);
    const paths = [
      `/labeling/item/${s.items[0]}`, `/labeling/item/${s.items[0]}/comparison`, `/labeling/next?phase=normal&task=manual`, `/labeling/next?phase=normal&task=llm`,
      `/data-items?limit=50`, `/data-items/${s.items[0]}`, `/assignments/my`, `/stats/overview`, `/stats/label-distribution`, `/stats/time-analysis`, `/viz/stats`,
      `/phase2/state`, `/phase2/units?condition=prompt1`, `/phase2/units?condition=prompt2`, `/conflicts`, `/messages`, `/notifications`, `/coding-scheme`, `/prompts`, `/few-shot`,
      `/llm/custom/count?item_id=${s.items[0]}`, `/audit-log`, `/export`, `/export/provenance`, `/export/provenance?table=proposals`, `/viz/llm-confidence`, `/al/scores`, `/phase2/dashboard`
    ];
    for (const p of paths) {
      const r = await a.get(s.P(p));
      for (const id of ids) expect(r.text, `${p} leaked ${id}`).not.toContain(id);
      expect(r.text, p).not.toMatch(/"(proposed_label|ai_label)":"[A-Z_]+"/);
      expect(r.text, p).not.toMatch(/"predicted_label":"[A-Z_]+"/);
    }
    expect((await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).json.error).toBe("h1_required");
    expect((await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1", regenerate: true })).json.error).toBe("h1_required");
    for (const p of ["llm/run", "llm/run-batch", "llm/accept"]) expect((await a.post(s.P(`/${p}`), { item_id: s.items[0] })).status).toBe(410);
    expect((await a.get(s.P("/phase2/units?condition=prompt1"))).json.units).toEqual([]);
  });

  it("a different session / browser for the same participant gains nothing (gate is server-side per user)", async () => {
    const s = await mk(["s1", "s2"]);
    await owner.post(s.P("/phase2/open"), { open: true });
    const a2 = await new Client(a.email).login();
    expect((await a2.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).json.error).toBe("h1_required");
    await s.h1(a, s.items[0], "POSITIVE");
    expect((await a2.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).status).toBe(200); // same user, other session: allowed only after H1
    expect((await a2.post(s.P("/phase2/proposal"), { item_id: s.items[1], prompt_condition: "prompt1" })).json.error).toBe("h1_required");
  });

  it("racing H1 submission against proposal requests never yields a proposal before H1 existed", async () => {
    const s = await mk(Array.from({ length: 6 }, (_, i) => `race unit ${i}`));
    await owner.post(s.P("/phase2/open"), { open: true });
    const outcomes = await Promise.all(s.items.map(async (id) => {
      const [h1, prop] = await Promise.all([s.h1(a, id, "NEUTRAL"), a.post(s.P("/phase2/proposal"), { item_id: id, prompt_condition: "prompt1" })]);
      return { id, h1: h1.status, prop: prop.status, err: prop.json?.error };
    }));
    const rows = await s.prov();
    const proposals = await s.props();
    for (const o of outcomes) {
      expect(o.h1).toBe(200);
      if (o.prop === 200) {
        const r = rows.find((x) => x.item_id === o.id)!;
        // per unit: the proposal for this unit was generated only after this unit's own H1 existed
        const prop = proposals.find((p: any) => p.item_id === o.id);
        expect(prop, `${o.id}: proposal row`).toBeTruthy();
        expect(String(prop.created_at) >= String(r.h1_submitted_at), `${o.id}: proposal before its own H1`).toBe(true);
        // session-wide: an H1 committed after the participant's first exposure (possibly through ANOTHER unit in this race)
        // must be reported as such, never as independent
        const late = r.h1_submitted_at > r.first_ai_exposure_at;
        expect(r.h1_independence, `${o.id}`).toBe(late ? "after_first_ai_exposure" : "before_first_ai_exposure");
      } else expect(o.err).toBe("h1_required");
    }
  });

  it("H1 is frozen participant-wide after the first AI exposure; late H1 is flagged, never reported as independent", async () => {
    const s = await mk(["f1", "f2", "f3"]);
    await s.h1(a, s.items[0], "POSITIVE");
    await s.h1(b, s.items[0], "NEGATIVE");
    await owner.post(s.P("/phase2/open"), { open: true });
    expect((await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).status).toBe(200); // a is now exposed
    expect((await a.post(s.P("/labeling/undo"), { item_id: s.items[0], phase: "normal" })).json.error).toBe("h1_locked");
    expect((await s.h1(a, s.items[1], "MIXED")).status).toBe(200); // late H1 on another unit is possible…
    const rows = await s.prov();
    const aRows = rows.filter((r) => r.h1_independence === "before_first_ai_exposure" || r.h1_independence === "after_first_ai_exposure");
    expect(aRows.find((r) => r.item_id === s.items[0])!.h1_independence).toBe("before_first_ai_exposure");
    expect(aRows.find((r) => r.item_id === s.items[1])!.h1_independence).toBe("after_first_ai_exposure"); // …but never claimed as independent
    expect(rows.filter((r) => r.h1_independence === "no_ai_exposure_recorded")).toHaveLength(1); // b was never exposed
    const dash = (await owner.get(s.P("/phase2/dashboard"))).json;
    expect(dash.h1_independence_counts).toMatchObject({ before_first_ai_exposure: 1, after_first_ai_exposure: 1, no_ai_exposure_recorded: 1, unverified_legacy: 0 });
    const late = rows.find((r) => r.item_id === s.items[1])!;
    expect(late.h1_before_phase2_open).toBe("0");
  });
});

describe("3.2 exact proposal attribution", () => {
  it("H2 is bound to the proposal id submitted, not to the latest proposal", async () => {
    const s = await mk(["attr one", "attr two"]);
    await owner.post(s.P("/phase2/open"), { open: true });
    await s.h1(a, s.items[0], "POSITIVE"); await s.h1(b, s.items[0], "NEGATIVE");
    const p1 = (await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).json.proposal;
    const p2 = (await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt2" })).json.proposal;
    const p1b = (await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1", regenerate: true })).json.proposal; // newer version of p1
    expect(new Set([p1.proposal_id, p2.proposal_id, p1b.proposal_id]).size).toBe(3);
    // stale screen: the participant saw p1 (older) and p2; decides on p2 although p1b is newest
    const d = await a.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: p2.proposal_id, action: "accept" });
    expect(d.json.decision).toMatchObject({ proposal_id: p2.proposal_id, prompt_condition: "prompt2", proposed_label: p2.proposed_label });
    // b decides on the OLD p1 version explicitly (shared proposal, own H1)
    const d2 = await b.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: p1.proposal_id, action: "accept" });
    expect(d2.status).toBe(200);
    const rows = await s.prov();
    const decided = rows.filter((r) => r.item_id === s.items[0] && r.h2_status === "submitted");
    expect(decided.map((r) => r.proposal_id).sort()).toEqual([p2.proposal_id, p1.proposal_id].sort());
    expect(decided.find((r) => r.proposal_id === p1.proposal_id)!.prompt_condition).toBe("prompt1");
    expect(decided.some((r) => r.proposal_id === p1b.proposal_id)).toBe(false);
  });
  it("concurrent proposal generation appends distinct rows and each remains addressable", async () => {
    const s = await mk(["conc one"]);
    await owner.post(s.P("/phase2/open"), { open: true });
    await s.h1(a, s.items[0], "NEUTRAL");
    const rs = await Promise.all(Array.from({ length: 6 }, () => a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1", regenerate: true })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    const ids = rs.map((r) => r.json.proposal.proposal_id);
    expect(new Set(ids).size).toBe(6);
    expect((await s.props()).filter((p) => p.item_id === s.items[0])).toHaveLength(6);
    const pick = ids[3];
    const d = await a.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: pick, action: "accept" });
    expect(d.json.decision.proposal_id).toBe(pick);
  });
  it("cross-unit, cross-project, unknown and unseen-H1 proposals are refused", async () => {
    const s = await mk(["x one", "x two"]);
    const t = await mk(["y one"]);
    for (const x of [s, t]) await owner.post(x.P("/phase2/open"), { open: true });
    await s.h1(a, s.items[0], "POSITIVE"); await s.h1(a, s.items[1], "POSITIVE"); await t.h1(a, t.items[0], "POSITIVE");
    const ps0 = (await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).json.proposal;
    const pt0 = (await a.post(t.P("/phase2/proposal"), { item_id: t.items[0], prompt_condition: "prompt1" })).json.proposal;
    expect((await a.post(s.P("/phase2/decide"), { item_id: s.items[1], proposal_id: ps0.proposal_id, action: "accept" })).json.error).toBe("proposal_not_found"); // other unit
    expect((await a.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: pt0.proposal_id, action: "accept" })).json.error).toBe("proposal_not_found"); // other project
    expect((await a.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: "prop_does_not_exist", action: "accept" })).json.error).toBe("proposal_not_found");
    expect((await b.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: ps0.proposal_id, action: "accept" })).json.error).toBe("h1_required"); // b has no H1
    expect((await b.get(s.P("/phase2/units?condition=prompt1"))).json.units).toEqual([]);
    expect((await c3.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: ps0.proposal_id, action: "accept" })).status).toBe(403); // not a member
    // accept-all with a proposal of the right unit but another condition
    const wrongCond = (await a.post(s.P("/phase2/proposal"), { item_id: s.items[1], prompt_condition: "prompt2" })).json.proposal;
    const mix = await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: [{ item_id: s.items[1], proposal_id: wrongCond.proposal_id }] });
    expect(mix.json.error).toBe("batch_rejected");
    expect(mix.json.problems[0].reason).toBe("condition_mismatch");
  });
  it("an invalid_output proposal can never be accepted individually or in bulk", async () => {
    const s = await mk(["[[BAD]] unit", "ok unit"], "live");
    await owner.post(s.P("/phase2/open"), { open: true });
    await s.h1(a, s.items[0], "POSITIVE"); await s.h1(a, s.items[1], "POSITIVE");
    const bad = await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" });
    expect(bad.status).toBe(502);
    const badId = bad.json.proposal_id;
    expect(badId).toBeTruthy();
    expect((await a.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: badId, action: "accept" })).json.error).toBe("proposal_invalid");
    const ok = (await a.post(s.P("/phase2/proposal"), { item_id: s.items[1], prompt_condition: "prompt1" })).json.proposal;
    const r = await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: [{ item_id: s.items[0], proposal_id: badId }, { item_id: s.items[1], proposal_id: ok.proposal_id }] });
    expect(r.json.error).toBe("batch_rejected");
    expect((await s.prov()).filter((x) => x.h2_status === "submitted")).toHaveLength(0); // atomic: the good unit was not accepted either
  });
});

describe("3.3 Accept All atomicity and idempotency", () => {
  async function ready(n: number) {
    const s = await mk(Array.from({ length: n }, (_, i) => (i % 2 ? `dup text` : `unique text ${i}`))); // includes duplicate texts with distinct unit ids
    await owner.post(s.P("/phase2/open"), { open: true });
    for (const id of s.items) await s.h1(a, id, "NEUTRAL");
    const items: Array<{ item_id: string; proposal_id: string }> = [];
    for (const id of s.items) items.push({ item_id: id, proposal_id: (await a.post(s.P("/phase2/proposal"), { item_id: id, prompt_condition: "prompt1" })).json.proposal.proposal_id });
    return { ...s, items2: items };
  }
  it("duplicate texts are separate units; each gets its own H2 row bound to its own proposal", async () => {
    const s = await ready(6);
    const r = await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: s.items2 });
    expect(r.status).toBe(200);
    const rows = (await s.prov()).filter((x) => x.h2_status === "submitted");
    expect(rows).toHaveLength(6);
    for (const it of s.items2) expect(rows.find((x) => x.item_id === it.item_id)!.proposal_id).toBe(it.proposal_id);
  });
  it("any bad entry rejects the entire batch and writes nothing", async () => {
    const s = await ready(5);
    const decided = await a.post(s.P("/phase2/decide"), { item_id: s.items2[0].item_id, proposal_id: s.items2[0].proposal_id, action: "accept" });
    expect(decided.status).toBe(200);
    const cases: Array<[string, any[]]> = [
      ["already_decided", s.items2],
      ["proposal_not_found", [...s.items2.slice(1, 3), { item_id: s.items2[3].item_id, proposal_id: "prop_bogus" }]],
      ["proposal_not_found", [{ item_id: s.items2[1].item_id, proposal_id: s.items2[2].proposal_id }]],
      ["h1_required", [{ item_id: "u_unknown", proposal_id: s.items2[1].proposal_id }]]
    ];
    for (const [reason, items] of cases) {
      const r = await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items });
      expect(r.status).toBe(409);
      expect(r.json.error).toBe("batch_rejected");
      expect(r.json.problems.map((p: any) => p.reason)).toContain(reason);
    }
    expect((await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: [s.items2[1], s.items2[1]] })).json.error).toBe("duplicate_item");
    expect((await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: [] })).json.error).toBe("missing_field");
    expect((await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: [{ item_id: 5 }] })).json.error).toBe("invalid_field");
    const rows = await s.prov();
    expect(rows.filter((x) => x.h2_status === "submitted")).toHaveLength(1); // only the individual accept; the earlier decision is unchanged
    expect(rows.filter((x) => x.interaction_type === "bulk_accept")).toHaveLength(0);
    expect(rows.find((x) => x.item_id === s.items2[0].item_id)!.interaction_type).toBe("accept");
  });
  it("accepts exactly the proposals shown, even if newer ones were generated meanwhile (stale screen)", async () => {
    const s = await ready(3);
    const regen = (await a.post(s.P("/phase2/proposal"), { item_id: s.items2[0].item_id, prompt_condition: "prompt1", regenerate: true })).json.proposal;
    expect(regen.proposal_id).not.toBe(s.items2[0].proposal_id);
    const r = await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: s.items2 });
    expect(r.status).toBe(200);
    const row = (await s.prov()).find((x) => x.item_id === s.items2[0].item_id)!;
    expect(row.proposal_id).toBe(s.items2[0].proposal_id);
    expect(row.proposal_id).not.toBe(regen.proposal_id);
  });
  it("idempotency: replay returns the same batch; same id with different payload is refused; interrupted request is safely retried", async () => {
    const s = await ready(4);
    const payload = { prompt_condition: "prompt1", items: s.items2.slice(0, 3), client_request_id: "bulk-1" };
    void a.post(s.P("/phase2/accept-all"), payload); // "interrupted": the client drops the response and retries
    await new Promise((r) => setTimeout(r, 50));
    const retry = await a.post(s.P("/phase2/accept-all"), payload);
    expect(retry.status).toBe(200);
    const again = await a.post(s.P("/phase2/accept-all"), payload);
    expect(again.json.idempotent).toBe(true);
    expect(again.json.batch_id).toBe(retry.json.batch_id);
    const conflict = await a.post(s.P("/phase2/accept-all"), { ...payload, items: s.items2.slice(0, 2) });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toBe("idempotency_conflict");
    const conflict2 = await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: [s.items2[3]], client_request_id: "bulk-1" });
    expect(conflict2.json.error).toBe("idempotency_conflict");
    const rows = (await s.prov()).filter((x) => x.interaction_type === "bulk_accept");
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.bulk_batch_id)).size).toBe(1);
    // individual decide: same request id, different action/payload
    const p = s.items2[3];
    expect((await a.post(s.P("/phase2/decide"), { item_id: p.item_id, proposal_id: p.proposal_id, action: "accept", client_request_id: "d-1" })).status).toBe(200);
    const pLabel = (await s.props()).find((x) => x.proposal_id === p.proposal_id)!.proposed_label;
    const other = await a.post(s.P("/phase2/decide"), { item_id: p.item_id, proposal_id: p.proposal_id, action: "override", final_label: CODE_NAMES.find((x) => x !== pLabel)!, client_request_id: "d-1" });
    expect(other.status).toBe(409);
    expect(other.json.error).toBe("idempotency_conflict");
  });
  it("concurrent individual and bulk submissions: all-or-nothing for the batch, one H2 per unit", async () => {
    for (let trial = 0; trial < 4; trial++) {
      const s = await ready(5);
      const [d, bulk] = await Promise.all([
        a.post(s.P("/phase2/decide"), { item_id: s.items2[2].item_id, proposal_id: s.items2[2].proposal_id, action: "accept" }),
        a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", items: s.items2 })
      ]);
      const rows = (await s.prov()).filter((x) => x.h2_status === "submitted");
      const bulkRows = rows.filter((x) => x.interaction_type === "bulk_accept");
      if (bulk.status === 200) { expect(bulkRows).toHaveLength(5); expect(d.status).toBe(409); }
      else { expect(bulkRows).toHaveLength(0); expect([409]).toContain(bulk.status); expect(d.status).toBe(200); expect(rows).toHaveLength(1); }
      expect(new Set(rows.map((r) => r.item_id)).size).toBe(rows.length);
    }
  });
  it("legacy deprecated fields are gone: accept-all with item_ids only is refused", async () => {
    const s = await ready(2);
    const r = await a.post(s.P("/phase2/accept-all"), { prompt_condition: "prompt1", item_ids: s.items, expected_count: 2 });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("missing_field");
  });
});

describe("3.4 authorized deletion is a controlled lifecycle", () => {
  it("ordinary operations cannot change history; deletion needs owner + two confirmations; counts-only tombstone is kept", async () => {
    const s = await mk(["del a", "del b"]);
    await owner.post(s.P("/phase2/open"), { open: true });
    await s.h1(a, s.items[0], "POSITIVE");
    const p = (await a.post(s.P("/phase2/proposal"), { item_id: s.items[0], prompt_condition: "prompt1" })).json.proposal;
    await a.post(s.P("/phase2/decide"), { item_id: s.items[0], proposal_id: p.proposal_id, action: "accept" });
    expect((await a.call("DELETE", `/api/projects/${s.proj}?confirm=${s.proj}&erase_provenance=yes`)).status).toBe(403); // member
    expect((await owner.call("DELETE", `/api/projects/${s.proj}`)).json.error).toBe("confirmation_required");
    const g = await owner.call("DELETE", `/api/projects/${s.proj}?confirm=${s.proj}`);
    expect(g.json).toMatchObject({ error: "provenance_present", counts: { h1: 1, proposals: 1, h2: 1 } });
    // history untouched after the refused deletion
    expect((await s.prov()).filter((x) => x.h2_status === "submitted")).toHaveLength(1);
    expect((await owner.call("DELETE", `/api/projects/${s.proj}?confirm=${s.proj}&erase_provenance=yes`)).status).toBe(200);
    expect((await owner.get(s.P("/export/provenance"))).status).toBeGreaterThanOrEqual(403);
  });
});

afterAll(() => { console.log(`[dev-runtime] worker-restart retries in provenance_edge: ${devRuntime.restartRetries}`); });
