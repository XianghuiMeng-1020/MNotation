import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { parseImport, splitDocuments } from "../importer";
import { chunkData } from "../chunker";
import { llmDocumentText, type DocumentContext } from "../documentContext";
import { buildSystemPrompt, buildUserMessage } from "../llm";

const EX = resolve(__dirname, "../../../../apps/web/public/examples");
const read = (rel: string) => new Uint8Array(readFileSync(resolve(EX, rel)));
const chunks = (format: string, bytes: Uint8Array, mode: "essay_sentences" | "essay_paragraphs") => {
  const r = parseImport(format, bytes, { mode });
  expect(r.ok, JSON.stringify(r.issues)).toBe(true);
  return chunkData({ columns: r.columns, rows: r.rows }, { mode, text_column: r.textColumn ?? undefined });
};

describe("document (essay) import keeps every unit inside its document", () => {
  it("txt: '---' separates documents, '# ' names them, blank lines are paragraphs", () => {
    const docs = splitDocuments("# One\nA. B.\n\nC.\n---\n\n# Two\nD.\n---\n   \n");
    expect(docs.map((d) => [d.title, d.text])).toEqual([["One", "A. B.\n\nC."], ["Two", "D."]]);
  });

  it("essays_example.txt -> three documents, ordered sentence units with document ids, paragraphs and positions", () => {
    const c = chunks("txt", read("essays_example.txt"), "essay_sentences");
    const ids = [...new Set(c.map((u) => u.parent_doc_id))];
    expect(ids).toEqual(["doc_1", "doc_2", "doc_3"]);
    const a = c.filter((u) => u.parent_doc_id === "doc_1");
    expect(a.map((u) => u.chunk_index)).toEqual(a.map((_, i) => i + 1));
    expect(a[0].content_text).toBe("Remote learning changed how I study.");
    expect(a[0].context_json).toMatchObject({ doc_id: "doc_1", doc_title: "Essay A: Learning online", paragraph_index: 1, unit_index: 1, doc_units: a.length });
    expect(a.at(-1)!.context_json.paragraph_index).toBe(3);
    // no separator or title line ever becomes a unit
    expect(c.some((u) => /^(-{3,}|#\s)/.test(u.content_text))).toBe(false);
    // Chinese sentences split on 。
    expect(c.filter((u) => u.parent_doc_id === "doc_3").map((u) => u.content_text)[0]).toBe("学校食堂的饭菜比去年便宜了。");
    // global ordering is the reading order across documents
    expect(c.map((u) => u.ordering)).toEqual(c.map((_, i) => i + 1));
  });

  it("essays_example.csv -> doc_id column is the document id; title kept; paragraphs inside a quoted cell preserved", () => {
    const c = chunks("csv", read("essays_example.csv"), "essay_paragraphs");
    expect([...new Set(c.map((u) => u.parent_doc_id))]).toEqual(["essay_A", "essay_B"]);
    expect(c.filter((u) => u.parent_doc_id === "essay_A")).toHaveLength(3);
    expect(c[0].context_json.doc_title).toBe("Learning online");
  });

  it("duplicate document ids are disambiguated, never merged", () => {
    const csv = strToU8('doc_id,text\nx,"First. Doc."\nx,"Second doc."\n');
    const c = chunks("csv", csv, "essay_sentences");
    expect([...new Set(c.map((u) => u.parent_doc_id))]).toEqual(["x", "x_2"]);
  });

  it("docx in document mode is one document whose paragraphs are preserved", () => {
    const xml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>One. Two.</w:t></w:r></w:p><w:p><w:r><w:t>Three.</w:t></w:r></w:p></w:body></w:document>`;
    const bytes = zipSync({ "word/document.xml": strToU8(xml) });
    const c = chunks("docx", bytes, "essay_sentences");
    expect(c.map((u) => [u.parent_doc_id, u.chunk_index, u.context_json.paragraph_index, u.content_text])).toEqual([["doc_1", 1, 1, "One."], ["doc_1", 2, 1, "Two."], ["doc_1", 3, 2, "Three."]]);
  });

  it("a document longer than the per-item limit is accepted in document mode (limit is per document)", () => {
    const long = Array.from({ length: 2500 }, (_, i) => `Sentence number ${i}.`).join(" ");
    expect(parseImport("txt", strToU8(long), {}).issues.map((i) => i.code)).toContain("TEXT_TOO_LONG"); // one-record-per-line mode
    const r = parseImport("txt", strToU8(long), { mode: "essay_sentences" });
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(1);
  });

  it("non-document modes are unchanged: txt is still one record per line, no document ids", () => {
    const r = parseImport("txt", read("essay_full_context_example.txt"), { mode: "sentences" });
    expect(r.columns).toEqual(["text"]);
    const c = chunkData({ columns: r.columns, rows: r.rows }, { mode: "sentences", text_column: "text" });
    expect(c.every((u) => u.parent_doc_id === undefined)).toBe(true);
  });
});

describe("context sent to the model", () => {
  const ctx = (n: number, target: number, len = 10): DocumentContext => ({
    doc_id: "d", doc_title: null, dataset_id: "ds", target_item_id: `i${target}`, target_index: target,
    units: Array.from({ length: n }, (_, i) => ({ item_id: `i${i + 1}`, unit_index: i + 1, paragraph_index: i < n / 2 ? 1 : 2, text: `${"x".repeat(len - 3)}${String(i + 1).padStart(3, "0")}` }))
  });

  it("whole document with the target marked, paragraphs kept", () => {
    const t = llmDocumentText(ctx(4, 3));
    expect(t.split("\n\n")).toHaveLength(2);
    expect(t).toContain("[[TARGET]]xxxxxxx003[[/TARGET]]");
    expect(t.match(/\[\[TARGET\]\]/g)).toHaveLength(1);
    expect(t).not.toContain("[…]");
  });

  it("long documents are cut to whole units around the target, never dropping the target", () => {
    const t = llmDocumentText(ctx(1000, 500, 100), 2000);
    expect(t.length).toBeLessThanOrEqual(2000 + 40);
    expect(t).toContain("[[TARGET]]");
    expect(t.startsWith("[…]")).toBe(true);
    expect(t.endsWith("[…]")).toBe(true);
    const before = t.indexOf("[[TARGET]]");
    expect(before).toBeGreaterThan(500); // context on both sides
    expect(t.length - before).toBeGreaterThan(500);
  });

  it("user message carries the document and repeats the unit; system prompt says to code only the target", () => {
    const u = buildUserMessage({ text: "B.", documentContext: "A. [[TARGET]]B.[[/TARGET]] C." });
    expect(u).toBe("Document:\nA. [[TARGET]]B.[[/TARGET]] C.\n\nUnit to code:\nB.");
    expect(buildUserMessage({ text: "B." })).toBe("B.");
    const sys = buildSystemPrompt({ text: "B.", labels: ["X", "Y"], prompt: "P", mode: "prompt1", documentContext: "…" });
    expect(sys).toContain("code ONLY the unit marked [[TARGET]]");
    expect(buildSystemPrompt({ text: "B.", labels: ["X"], prompt: "P", mode: "prompt1" })).not.toContain("[[TARGET]]");
  });
});
