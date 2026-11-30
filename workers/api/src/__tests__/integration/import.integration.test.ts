import { describe, expect, it, beforeAll } from "vitest";
import { Client, newProject, importFile, uniq, exampleBytes, b64, API } from "./client";

let owner: Client, other: Client, coder: Client;
beforeAll(async () => {
  owner = await new Client(`owner-${uniq()}@example.com`).login();
  other = await new Client(`other-${uniq()}@example.com`).login();
  coder = await new Client(`coder-${uniq()}@example.com`).login();
});

const items = async (c: Client, pid: string) => (await c.get(`/api/projects/${pid}/data-items?limit=1000`)).json.items as any[];

describe("health", () => {
  it("API is reachable", async () => { expect((await fetch(`${API}/api/health`)).status).toBe(200); });
});

describe("G01: every supported valid input imports into a usable project", () => {
  it("sentence CSV (15 rows, Chinese preserved)", async () => {
    const pid = await newProject(owner);
    const { up, proc } = await importFile(owner, pid, "sentence_example.csv", "csv");
    expect(up.status).toBe(200);
    expect(up.json.records).toBe(15);
    expect(proc!.json.count).toBe(15);
    const it = await items(owner, pid);
    expect(it).toHaveLength(15);
    expect(it.map((x) => x.content_text)).toContain("线上课程让我可以按自己的节奏学习。");
    expect(it.map((x) => x.ordering)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
  });
  it("sentence JSONL", async () => {
    const pid = await newProject(owner);
    const { proc } = await importFile(owner, pid, "sentence_example.jsonl", "jsonl");
    expect(proc!.json.count).toBe(5);
  });
  it("dialogue CSV with speaker, 2 turns per unit", async () => {
    const pid = await newProject(owner);
    const { proc } = await importFile(owner, pid, "dialogue_example.csv", "csv", { mode: "dialogue_turns", text_column: "text", speaker_column: "speaker", turn_size: 2 });
    expect(proc!.json.count).toBe(6);
    const it = await items(owner, pid);
    expect(it[0].content_text).toMatch(/^Tutor: What part/);
    expect(it[4].content_text).toContain("老师: 很好");
  });
  it("generic JSON and TXT", async () => {
    const p1 = await newProject(owner);
    expect((await importFile(owner, p1, "generic_example.json", "json", { mode: "row_per_item", id_column: "id" })).proc!.json.count).toBe(6);
    const p2 = await newProject(owner);
    expect((await importFile(owner, p2, "generic_example.txt", "txt")).proc!.json.count).toBe(5);
  });
  it("full-context essay: paragraphs and sentences modes", async () => {
    const p1 = await newProject(owner);
    const r1 = await importFile(owner, p1, "essay_full_context_example.txt", "txt", { mode: "paragraphs", text_column: "text" });
    // .txt is split per line first; essay paragraphs are single lines → paragraphs mode joins them with \n, so use sentences for context units
    expect(r1.proc!.status).toBe(200);
    const p2 = await newProject(owner);
    const r2 = await importFile(owner, p2, "essay_full_context_example.txt", "txt", { mode: "sentences", text_column: "text" });
    expect(r2.proc!.json.count).toBeGreaterThan(10);
  });
  it("large (1.5 MB) CSV uploads and processes", async () => {
    const pid = await newProject(owner);
    const big = new TextEncoder().encode("id,text\n" + Array.from({ length: 15000 }, (_, i) => `${i},"${"word ".repeat(18).trim()} ${i}"`).join("\n"));
    expect(big.length).toBeGreaterThan(1_300_000);
    const { up, proc } = await importFile(owner, pid, big, "csv");
    expect(up.status).toBe(200);
    expect(proc!.json.count).toBe(15000);
    expect((await owner.get(`/api/projects/${pid}/data-items?limit=1000`)).json.items).toHaveLength(1000);
  }, 120_000);
  it("UTF-8 BOM CSV", async () => {
    const pid = await newProject(owner);
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("text\nbom ok\n")]);
    const { proc } = await importFile(owner, pid, bytes, "csv");
    expect(proc!.json.count).toBe(1);
    expect((await items(owner, pid))[0].content_text).toBe("bom ok");
  });
});

describe("G02: invalid inputs produce actionable errors and create no items", () => {
  const cases: Array<[string, string, string, number | undefined]> = [
    ["invalid/empty.csv", "csv", "EMPTY_FILE", undefined],
    ["invalid/unclosed_quote.csv", "csv", "CSV_UNTERMINATED_QUOTE", 2],
    ["invalid/bad_line.jsonl", "jsonl", "JSONL_PARSE_ERROR", 2],
    ["invalid/not_an_array.json", "json", "JSON_NOT_ARRAY", undefined],
    ["invalid/too_many_fields.csv", "csv", "TOO_MANY_FIELDS", 2],
    ["invalid/no_text.csv", "csv", "NO_VALID_RECORDS", undefined]
  ];
  for (const [file, fmt, code, line] of cases) {
    it(`${file} → ${code}`, async () => {
      const pid = await newProject(owner);
      const { up } = await importFile(owner, pid, file, fmt);
      expect(up.status).toBe(422);
      expect(up.json.error).toBe("import_validation_failed");
      const issue = up.json.issues.find((i: any) => i.code === code);
      expect(issue, JSON.stringify(up.json.issues)).toBeTruthy();
      expect(up.json.message).toBeTruthy();
      if (line) expect(issue.line).toBe(line);
      expect(up.text).not.toMatch(/stack|\.ts:\d+|node_modules/);
      expect(await items(owner, pid)).toHaveLength(0);
    });
  }
  it("duplicate IDs are rejected at processing with the line number", async () => {
    const pid = await newProject(owner);
    const { up, proc } = await importFile(owner, pid, "invalid/duplicate_id.csv", "csv", { mode: "row_per_item", id_column: "id" });
    expect(up.status).toBe(200);
    expect(proc!.status).toBe(422);
    expect(proc!.json.issues.find((i: any) => i.code === "DUPLICATE_ID").line).toBe(4);
    expect(await items(owner, pid)).toHaveLength(0);
  });
  it("wrong text column names the available columns", async () => {
    const pid = await newProject(owner);
    const { proc } = await importFile(owner, pid, "sentence_example.csv", "csv", { mode: "row_per_item", text_column: "sentence" });
    expect(proc!.status).toBe(422);
    expect(proc!.json.message).toContain("id, text");
  });
  it("invalid base64 / unknown format / oversize / missing fields", async () => {
    const pid = await newProject(owner);
    const base = `/api/projects/${pid}/datasets/upload`;
    expect((await owner.post(base, { filename: "a.csv", file_format: "csv", content_base64: "***" })).json.error).toBe("invalid_base64");
    expect((await owner.post(base, { filename: "a.exe", file_format: "exe", content_base64: b64(new Uint8Array([1, 2])) })).json.issues[0].code).toBe("UNSUPPORTED_FORMAT");
    expect((await owner.post(base, { filename: "a.csv" })).json.error).toBe("missing_field");
    const huge = "A".repeat(Math.floor((10 * 1024 * 1024 * 4) / 3) + 100);
    expect((await owner.post(base, { filename: "a.csv", file_format: "csv", content_base64: huge })).status).toBe(413);
  });
  it("invalid chunk mode / bad regex rejected", async () => {
    const pid = await newProject(owner);
    const up = await owner.post(`/api/projects/${pid}/datasets/upload`, { filename: "a.csv", file_format: "csv", content_base64: b64(exampleBytes("sentence_example.csv")) });
    const base = `/api/projects/${pid}/datasets/${up.json.dataset_id}/configure`;
    expect((await owner.post(base, { mode: "nonsense" })).status).toBe(400);
    expect((await owner.post(base, { mode: "custom_delimiter", custom_delimiter: "(" })).status).toBe(400);
  });
});

describe("authorization and project isolation", () => {
  it("non-members cannot read, upload, configure or process", async () => {
    const pid = await newProject(owner);
    const { up } = await importFile(owner, pid, "sentence_example.csv", "csv");
    const ds = up.json.dataset_id;
    for (const [m, p, b] of [
      ["GET", `/api/projects/${pid}/datasets`, undefined],
      ["GET", `/api/projects/${pid}/data-items`, undefined],
      ["POST", `/api/projects/${pid}/datasets/upload`, { filename: "a.csv", file_format: "csv", content_base64: b64(new Uint8Array([65])) }],
      ["POST", `/api/projects/${pid}/datasets/${ds}/process`, {}],
      ["POST", `/api/projects/${pid}/datasets/${ds}/preview`, {}]
    ] as const) {
      const r = await other.call(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(403);
    }
    expect((await fetch(`${API}/api/projects/${pid}/datasets`)).status).toBe(401);
  });
  it("a dataset id from project A cannot be processed through project B", async () => {
    const a = await newProject(owner), b = await newProject(owner);
    const { up } = await importFile(owner, a, "sentence_example.csv", "csv");
    const r = await owner.post(`/api/projects/${b}/datasets/${up.json.dataset_id}/process`);
    expect(r.status).toBe(404);
  });
  it("coders (non-owner members) cannot upload or process data", async () => {
    const pid = await newProject(owner);
    expect((await owner.post(`/api/projects/${pid}/members`, { email: coder.email, role: "coder" })).status).toBe(200);
    const r = await coder.post(`/api/projects/${pid}/datasets/upload`, { filename: "a.csv", file_format: "csv", content_base64: b64(exampleBytes("sentence_example.csv")) });
    expect(r.status).toBe(403);
  });
  it("re-processing a dataset that already has labels is blocked (no orphaned labels)", async () => {
    const pid = await newProject(owner);
    const { up } = await importFile(owner, pid, "sentence_example.csv", "csv");
    await owner.post(`/api/projects/${pid}/assignments/generate`);
    const next = await owner.get(`/api/projects/${pid}/labeling/next?phase=normal&task=manual`);
    const sub = await owner.post(`/api/projects/${pid}/labeling/submit`, { item_id: next.json.item.item_id, label: "POSITIVE", phase: "normal" });
    expect(sub.status).toBe(200);
    const again = await owner.post(`/api/projects/${pid}/datasets/${up.json.dataset_id}/process`);
    expect(again.status).toBe(409);
    expect(again.json.error).toBe("dataset_in_use");
    expect(await items(owner, pid)).toHaveLength(15);
  });
});
