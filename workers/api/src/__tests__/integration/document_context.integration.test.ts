import { describe, expect, it, beforeAll } from "vitest";
import { Client, newProject, importFile, uniq, exampleBytes } from "./client";

const STUB = process.env.STUB_BASE ?? "http://localhost:8798";
/** chat-completion requests the stub received (its own /__calls reads are recorded too and are skipped) */
const chatCalls = async () => ((await (await fetch(`${STUB}/__calls`)).json()) as any[]).filter((c) => String(c.url).endsWith("/chat/completions"));

let owner: Client, coder: Client, outsider: Client;

async function essayProject(provider: "mock" | "live" = "mock", file = "essays_example.txt", format = "txt") {
  const pid = await newProject(owner, "essay " + uniq());
  const imp = await importFile(owner, pid, file, format, { mode: "essay_sentences" }, file);
  expect(imp.proc!.status, JSON.stringify(imp.proc!.json)).toBe(200);
  expect((await owner.post(`/api/projects/${pid}/members`, { email: coder.email, role: "coder" })).status).toBe(200);
  await owner.post(`/api/projects/${pid}/assignments/generate`);
  await owner.post(`/api/projects/${pid}/phase2/settings`, { llm_provider: provider });
  const items = (await owner.get(`/api/projects/${pid}/data-items?limit=1000`)).json.items as any[];
  return { pid, items, P: (p: string) => `/api/projects/${pid}${p}` };
}

beforeAll(async () => {
  owner = await new Client(`docowner-${uniq()}@example.com`).login();
  coder = await new Client(`doccoder-${uniq()}@example.com`).login();
  outsider = await new Client(`docout-${uniq()}@example.com`).login();
});

describe("full-document (essay) context", () => {
  it("import stores parent document id and in-document order for every unit; other modes store none", async () => {
    const s = await essayProject();
    const byDoc = new Map<string, any[]>();
    for (const it of s.items) byDoc.set(it.parent_doc_id, [...(byDoc.get(it.parent_doc_id) ?? []), it]);
    expect([...byDoc.keys()].sort()).toEqual(["doc_1", "doc_2", "doc_3"]);
    for (const units of byDoc.values()) {
      const idx = units.map((u) => u.chunk_index).sort((x, y) => x - y);
      expect(idx).toEqual(idx.map((_, i) => i + 1));
    }
    const plain = await newProject(owner, "plain " + uniq());
    await importFile(owner, plain, "sentence_example.csv", "csv");
    const pItems = (await owner.get(`/api/projects/${plain}/data-items?limit=1000`)).json.items as any[];
    expect(pItems.every((i) => i.parent_doc_id === null)).toBe(true);
  });

  it("document-context returns the ordered document text only (no labels / AI) to members; outsiders and other projects get nothing", async () => {
    const s = await essayProject();
    const target = s.items.find((i) => i.parent_doc_id === "doc_2" && i.chunk_index === 4)!;
    await coder.post(s.P("/labeling/submit"), { item_id: target.item_id, label: "POSITIVE", phase: "normal" });
    const r = await coder.get(s.P(`/items/${target.item_id}/document-context`));
    expect(r.status).toBe(200);
    const d = r.json.document;
    expect(d.doc_id).toBe("doc_2");
    expect(d.doc_title).toBe("Essay B: Group projects");
    expect(d.target_item_id).toBe(target.item_id);
    expect(d.target_index).toBe(4);
    expect(d.units.map((u: any) => u.unit_index)).toEqual(d.units.map((_: any, i: number) => i + 1));
    expect(d.units[3].text).toBe(target.content_text);
    expect(new Set(d.units.map((u: any) => u.paragraph_index))).toEqual(new Set([1, 2, 3]));
    expect(JSON.stringify(r.json)).not.toMatch(/POSITIVE|label|proposal/i);
    expect((await outsider.get(s.P(`/items/${target.item_id}/document-context`))).status).toBe(403);
    // an item id from another project is not resolvable through this project
    const other = await essayProject();
    expect((await owner.get(other.P(`/items/${target.item_id}/document-context`))).status).toBe(404);
    // non-document unit: explicit null, not an error
    const plain = await newProject(owner, "plain " + uniq());
    await importFile(owner, plain, "sentence_example.csv", "csv");
    const it0 = ((await owner.get(`/api/projects/${plain}/data-items?limit=1`)).json.items as any[])[0];
    expect((await owner.get(`/api/projects/${plain}/items/${it0.item_id}/document-context`)).json).toEqual({ document: null });
  });

  it("H1 next-unit payload names the document; Phase 2 is still refused before H1 for that unit", async () => {
    const s = await essayProject();
    const next = (await coder.get(s.P("/labeling/next?phase=normal&task=manual"))).json.item;
    expect(next.doc_id).toMatch(/^doc_\d$/);
    expect(next.unit_index).toBeGreaterThan(0);
    await owner.post(s.P("/phase2/open"), { open: true });
    const r = await coder.post(s.P("/phase2/proposal"), { item_id: next.item_id, prompt_condition: "prompt1" });
    expect(r.json.error).toBe("h1_required");
  });

  it("live provider receives the whole document with the unit marked; scope is recorded on the proposal and in every export", async () => {
    const s = await essayProject("live");
    const target = s.items.find((i) => i.parent_doc_id === "doc_1" && i.chunk_index === 5)!;
    await coder.post(s.P("/labeling/submit"), { item_id: target.item_id, label: "NEUTRAL", phase: "normal" });
    await owner.post(s.P("/phase2/open"), { open: true });
    const before = (await chatCalls()).length;
    const r = await coder.post(s.P("/phase2/proposal"), { item_id: target.item_id, prompt_condition: "prompt1" });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.proposal.context_scope).toBe("document");
    const call = (await chatCalls()).slice(before).at(-1);
    expect(call.user).toContain(`[[TARGET]]${target.content_text}[[/TARGET]]`);
    expect(call.user).toContain("Remote learning changed how I study."); // other sentences of the same essay
    expect(call.user).not.toContain("Group projects are often"); // never another document
    expect(call.user.endsWith(`Unit to code:\n${target.content_text}`)).toBe(true);
    expect(call.system).toContain("code ONLY the unit marked [[TARGET]]");
    await coder.post(s.P("/phase2/decide"), { item_id: target.item_id, proposal_id: r.json.proposal.proposal_id, action: "accept", client_request_id: uniq() });

    const units = (await owner.get(s.P("/export/provenance?table=units&format=json"))).json.records as any[];
    const row = units.find((u) => u.item_id === target.item_id);
    expect(row).toMatchObject({ doc_id: "doc_1", unit_index_in_doc: 5, context_scope: "document", proposal_id: r.json.proposal.proposal_id, interaction_type: "accept" });
    const props = (await owner.get(s.P("/export/provenance?table=proposals&format=json"))).json.records as any[];
    expect(props.find((p) => p.proposal_id === r.json.proposal.proposal_id).context_scope).toBe("document");
    const csv = await owner.get(s.P("/export/provenance?table=units&format=csv"));
    expect(csv.text.split("\r\n")[0]).toContain("doc_id,unit_index_in_doc");

    // switching the scope to "unit": the model gets only the unit; the new proposal says so; the old one is untouched
    await owner.post(s.P("/phase2/settings"), { llm_context_scope: "unit" });
    const n2 = (await chatCalls()).length;
    const other = s.items.find((i) => i.parent_doc_id === "doc_1" && i.chunk_index === 6)!;
    await coder.post(s.P("/labeling/submit"), { item_id: other.item_id, label: "NEUTRAL", phase: "normal" });
    const r2 = await coder.post(s.P("/phase2/proposal"), { item_id: other.item_id, prompt_condition: "prompt1" });
    expect(r2.json.proposal.context_scope).toBe("unit");
    const call2 = (await chatCalls()).slice(n2).at(-1);
    expect(call2.user).toBe(other.content_text);
    const props2 = (await owner.get(s.P("/export/provenance?table=proposals&format=json"))).json.records as any[];
    expect(props2.find((p) => p.proposal_id === r.json.proposal.proposal_id).context_scope).toBe("document");
    expect((await owner.post(s.P("/phase2/settings"), { llm_context_scope: "paragraph" })).status).toBe(400);
  });

  it("CSV essays (doc_id column) keep the researcher's document ids", async () => {
    const s = await essayProject("mock", "essays_example.csv", "csv");
    expect([...new Set(s.items.map((i) => i.parent_doc_id))].sort()).toEqual(["essay_A", "essay_B"]);
  });

  it("a non-document project's proposals are unit-scoped and keep the pre-existing prompt hash", async () => {
    const pid = await newProject(owner, "plain " + uniq());
    await importFile(owner, pid, exampleBytes("sentence_example.csv"), "csv");
    await owner.post(`/api/projects/${pid}/members`, { email: coder.email, role: "coder" });
    await owner.post(`/api/projects/${pid}/assignments/generate`);
    await owner.post(`/api/projects/${pid}/phase2/settings`, { llm_provider: "mock" });
    const it0 = ((await owner.get(`/api/projects/${pid}/data-items?limit=1`)).json.items as any[])[0];
    await coder.post(`/api/projects/${pid}/labeling/submit`, { item_id: it0.item_id, label: "POSITIVE", phase: "normal" });
    await owner.post(`/api/projects/${pid}/phase2/open`, { open: true });
    const r = await coder.post(`/api/projects/${pid}/phase2/proposal`, { item_id: it0.item_id, prompt_condition: "prompt1" });
    expect(r.json.proposal.context_scope).toBe("unit");
    const p = ((await owner.get(`/api/projects/${pid}/export/provenance?table=proposals&format=json`)).json.records as any[])[0];
    const text = (await owner.get(`/api/projects/${pid}/prompts`)).json.prompt1 as string;
    const { createHash } = await import("node:crypto");
    expect(p.prompt_sha256).toBe(createHash("sha256").update(`prompt1\n${text}\n`).digest("hex"));
  });
});
