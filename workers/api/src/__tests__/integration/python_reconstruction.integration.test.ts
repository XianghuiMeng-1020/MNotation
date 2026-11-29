import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Client, importFile, newProject, uniq } from "./client";

/** Cross-check: the export produced by the Worker is audited by an independent Python implementation (scripts/reconstruct_provenance.py). */
describe("independent Python reconstruction of a real export", () => {
  it("recomputed transition categories and kappa agree with the exported ones, and the summary matches the dashboard", async () => {
    const owner = await new Client(`py-${uniq()}@example.org`).login();
    const pid = await newProject(owner, "py " + uniq());
    const csv = "id,text\n" + Array.from({ length: 12 }, (_, i) => `u${i},"Python audit sentence ${i}."`).join("\n");
    expect((await importFile(owner, pid, new TextEncoder().encode(csv), "csv")).proc!.status).toBe(200);
    await owner.post(`/api/projects/${pid}/assignments/generate`);
    await owner.post(`/api/projects/${pid}/phase2/settings`, { llm_provider: "mock" });
    await owner.post(`/api/projects/${pid}/phase2/open`, { open: true });
    const items = ((await owner.get(`/api/projects/${pid}/data-items?limit=100`)).json.items as any[]).map((i) => i.item_id as string);
    const labels = ["POSITIVE", "NEGATIVE", "MIXED", "NEUTRAL"];
    const props: Array<{ item_id: string; proposal_id: string; label: string }> = [];
    for (let i = 0; i < items.length; i++) {
      await owner.post(`/api/projects/${pid}/labeling/submit`, { item_id: items[i], label: labels[i % 4], phase: "normal" });
      const p = (await owner.post(`/api/projects/${pid}/phase2/proposal`, { item_id: items[i], prompt_condition: "prompt1" })).json.proposal;
      props.push({ item_id: items[i], proposal_id: p.proposal_id, label: p.proposed_label });
    }
    // first 4: single accept; next 4: override to a label different from both; last 4: Accept All
    for (const p of props.slice(0, 4)) expect((await owner.post(`/api/projects/${pid}/phase2/decide`, { item_id: p.item_id, proposal_id: p.proposal_id, action: "accept" })).status).toBe(200);
    for (const p of props.slice(4, 8)) {
      const h1 = labels[items.indexOf(p.item_id) % 4];
      const other = labels.find((l) => l !== p.label && l !== h1)!;
      expect((await owner.post(`/api/projects/${pid}/phase2/decide`, { item_id: p.item_id, proposal_id: p.proposal_id, action: "override", final_label: other })).status).toBe(200);
    }
    expect((await owner.post(`/api/projects/${pid}/phase2/accept-all`, { prompt_condition: "prompt1", items: props.slice(8).map((p) => ({ item_id: p.item_id, proposal_id: p.proposal_id })), expected_count: 4 })).status).toBe(200);

    const dir = mkdtempSync(join(tmpdir(), "py-recon-"));
    const exp = await owner.get(`/api/projects/${pid}/export/provenance?format=jsonl&table=units`);
    expect(exp.status).toBe(200);
    const file = join(dir, "units.jsonl");
    writeFileSync(file, exp.text);
    const out = join(dir, "summary.json");
    const script = resolve(__dirname, "../../../../../scripts/reconstruct_provenance.py");
    execFileSync("python3", [script, "--export", file, "--summary-out", out], { stdio: "pipe" }); // exits non-zero on any mismatch
    const sum = JSON.parse(readFileSync(out, "utf8"));
    expect(sum.mismatches).toEqual([]);
    expect(sum.summary.complete).toBe(12);
    expect(sum.summary.interaction_counts).toEqual({ accept: 4, override: 4, bulk_accept: 4 });

    const dash = (await owner.get(`/api/projects/${pid}/phase2/dashboard`)).json;
    for (const [k, v] of Object.entries(sum.summary.transition_counts)) expect(dash.transition_counts[k], k).toBe(v);
    const k1 = dash.h1_vs_ai.kappa, k2 = dash.h2_vs_ai.kappa;
    for (const [py, js] of [[sum.summary.kappa_h1_vs_ai, k1], [sum.summary.kappa_h2_vs_ai, k2]] as const) {
      if (py === null) expect(js).toBeNull(); else expect(Math.abs(py - js)).toBeLessThan(1e-9);
    }
  });

  it("essays are rebuilt in order from doc_id + unit_index_in_doc of a real export", async () => {
    const owner = await new Client(`pydoc-${uniq()}@example.org`).login();
    const pid = await newProject(owner, "pydoc " + uniq());
    const essays = "# One\nFirst sentence of one. Second sentence of one.\n\nThird sentence of one.\n---\n# Two\nOnly paragraph of two. It has two sentences.";
    expect((await importFile(owner, pid, new TextEncoder().encode(essays), "txt", { mode: "essay_sentences" }, "essays.txt")).proc!.status).toBe(200);
    await owner.post(`/api/projects/${pid}/assignments/generate`);
    // label in reverse order so the export order is not what proves the reconstruction
    const items = ((await owner.get(`/api/projects/${pid}/data-items?limit=100`)).json.items as any[]).map((i) => i.item_id as string).reverse();
    for (const id of items) expect((await owner.post(`/api/projects/${pid}/labeling/submit`, { item_id: id, label: "POSITIVE", phase: "normal" })).status).toBe(200);

    const dir = mkdtempSync(join(tmpdir(), "py-doc-"));
    const exp = await owner.get(`/api/projects/${pid}/export/provenance?format=jsonl&table=units&include_text=1`);
    expect(exp.status).toBe(200);
    const file = join(dir, "units.jsonl"), docsOut = join(dir, "docs.json");
    writeFileSync(file, exp.text);
    const script = resolve(__dirname, "../../../../../scripts/reconstruct_provenance.py");
    execFileSync("python3", [script, "--export", file, "--documents-out", docsOut], { stdio: "pipe" });
    const docs = JSON.parse(readFileSync(docsOut, "utf8"));
    expect(Object.keys(docs).sort()).toEqual(["doc_1", "doc_2"]);
    expect(docs.doc_1.map((u: any) => u.text)).toEqual(["First sentence of one.", "Second sentence of one.", "Third sentence of one."]);
    expect(docs.doc_2.map((u: any) => u.text)).toEqual(["Only paragraph of two.", "It has two sentences."]);
    expect(docs.doc_1.map((u: any) => u.unit_index)).toEqual([1, 2, 3]);
  });
});
