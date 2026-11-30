import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { parseImport, base64ToBytes, bytesToBase64, sanitizeFilename, decodeUtf8, parseDelimited } from "../importer";
import { chunkData } from "../chunker";

const EX = resolve(__dirname, "../../../../apps/web/public/examples");
const read = (rel: string) => new Uint8Array(readFileSync(resolve(EX, rel)));
const codes = (r: { issues: Array<{ code: string }> }) => r.issues.map((i) => i.code);

describe("valid example files import", () => {
  it("sentence csv", () => {
    const r = parseImport("csv", read("sentence_example.csv"));
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(15);
    expect(r.textColumn).toBe("text");
    expect(r.rows[6].text).toBe("线上课程让我可以按自己的节奏学习。");
    expect(r.rows[13].text).toContain("pace was too fast; other times"); // ; inside quotes is not a delimiter
  });
  it("sentence jsonl", () => {
    const r = parseImport("jsonl", read("sentence_example.jsonl"));
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(5);
  });
  it("dialogue csv + dialogue_turns chunking keeps speakers", () => {
    const r = parseImport("csv", read("dialogue_example.csv"), { speakerColumn: "speaker", mode: "dialogue_turns" });
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(12);
    const chunks = chunkData({ columns: r.columns, rows: r.rows }, { mode: "dialogue_turns", text_column: "text", speaker_column: "speaker", turn_size: 2 });
    expect(chunks).toHaveLength(6);
    expect(chunks[0].content_text).toBe("Tutor: What part of the problem did you try first?\nStudent: I started by drawing the triangle, but I got stuck on the angle.");
  });
  it("generic json and txt", () => {
    const j = parseImport("json", read("generic_example.json"), { idColumn: "id" });
    expect(j.ok).toBe(true);
    expect(j.rows).toHaveLength(6);
    const t = parseImport("txt", read("generic_example.txt"));
    expect(t.ok).toBe(true);
    expect(t.rows).toHaveLength(5);
  });
  it("full-context essay: paragraphs and sentences chunking", () => {
    const r = parseImport("txt", read("essay_full_context_example.txt"));
    expect(r.ok).toBe(true);
    const para = chunkData({ columns: r.columns, rows: [{ text: Buffer.from(read("essay_full_context_example.txt")).toString("utf8").trim() }] }, { mode: "paragraphs", text_column: "text" });
    expect(para).toHaveLength(4);
    const sent = chunkData({ columns: ["text"], rows: [{ text: Buffer.from(read("essay_full_context_example.txt")).toString("utf8").trim() }] }, { mode: "sentences", text_column: "text" });
    expect(sent.length).toBeGreaterThan(10);
  });
  it("codebook example is well-formed", () => {
    const cb = JSON.parse(Buffer.from(read("codebook_example.json")).toString("utf8"));
    expect(cb.map((c: any) => c.code)).toEqual(["POSITIVE", "NEGATIVE", "MIXED", "NEUTRAL"]);
  });
});

describe("invalid example files are rejected with actionable messages", () => {
  it("empty file", () => {
    const r = parseImport("csv", read("invalid/empty.csv"));
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("EMPTY_FILE");
    expect(r.issues[0].hint).toBeTruthy();
  });
  it("unclosed quote reports the line", () => {
    const r = parseImport("csv", read("invalid/unclosed_quote.csv"));
    expect(r.ok).toBe(false);
    const i = r.issues.find((x) => x.code === "CSV_UNTERMINATED_QUOTE")!;
    expect(i.line).toBe(2);
    expect(i.example).toContain("id,text");
  });
  it("bad jsonl line reports line number", () => {
    const r = parseImport("jsonl", read("invalid/bad_line.jsonl"));
    expect(r.ok).toBe(false);
    const i = r.issues.find((x) => x.code === "JSONL_PARSE_ERROR")!;
    expect(i.line).toBe(2);
    expect(i.example).toContain('"text"');
  });
  it("duplicate ids", () => {
    const r = parseImport("csv", read("invalid/duplicate_id.csv"), { idColumn: "id" });
    expect(r.ok).toBe(false);
    const i = r.issues.find((x) => x.code === "DUPLICATE_ID")!;
    expect(i.line).toBe(4);
    expect(i.message).toContain("a1");
  });
  it("json that is not an array", () => {
    const r = parseImport("json", read("invalid/not_an_array.json"));
    expect(codes(r)).toContain("JSON_NOT_ARRAY");
  });
  it("too many fields suggests quoting", () => {
    const r = parseImport("csv", read("invalid/too_many_fields.csv"));
    expect(r.ok).toBe(false);
    expect(r.issues.find((x) => x.code === "TOO_MANY_FIELDS")!.hint).toContain("double quotes");
  });
  it("all-empty text column", () => {
    const r = parseImport("csv", read("invalid/no_text.csv"));
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("NO_VALID_RECORDS");
  });
  it("configured text column missing lists available columns", () => {
    const r = parseImport("csv", read("sentence_example.csv"), { textColumn: "sentence" });
    expect(r.ok).toBe(false);
    const i = r.issues.find((x) => x.code === "TEXT_COLUMN_NOT_FOUND")!;
    expect(i.message).toContain("id, text");
    expect(i.field).toBe("sentence");
  });
  it("unsupported extension", () => {
    expect(codes(parseImport("exe", new Uint8Array([1, 2, 3])))).toContain("UNSUPPORTED_FORMAT");
  });
  it("does not leak internals in messages", () => {
    const r = parseImport("json", strToU8("{broken"));
    for (const i of r.issues) expect(JSON.stringify(i)).not.toMatch(/at \w+ \(|node_modules|\.ts:\d+/);
  });
});

describe("encoding and CSV robustness", () => {
  it("UTF-8 BOM is stripped (first header is not corrupted)", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...strToU8("text\nhello\n")]);
    const r = parseImport("csv", bom);
    expect(r.columns).toEqual(["text"]);
    expect(r.stats.hadBom).toBe(true);
    expect(r.rows[0].text).toBe("hello");
  });
  it("CRLF, CR and mixed line endings", () => {
    for (const nl of ["\r\n", "\r", "\n"]) {
      const r = parseImport("csv", strToU8(`id,text${nl}1,a${nl}2,b${nl}`));
      expect(r.rows.map((x) => x.text)).toEqual(["a", "b"]);
    }
  });
  it("quoted fields may contain commas, quotes and line breaks", () => {
    const csv = 'id,text\n1,"He said ""hi"", then\nleft."\n2,plain\n';
    const r = parseImport("csv", strToU8(csv));
    expect(r.ok).toBe(true);
    expect(r.rows[0].text).toBe('He said "hi", then\nleft.');
    expect(r.rows).toHaveLength(2);
  });
  it("semicolon and tab delimiters", () => {
    expect(parseImport("csv", strToU8("id;text\n1;a")).rows[0].text).toBe("a");
    expect(parseImport("tsv", strToU8("id\ttext\n1\ta")).rows[0].text).toBe("a");
  });
  it("invalid UTF-8 produces a warning, not silent corruption", () => {
    const r = parseImport("csv", new Uint8Array([...strToU8("text\n"), 0xff, 0xfe, 0x41]));
    expect(codes(r)).toContain("INVALID_UTF8");
  });
  it("emoji and CJK round-trip through base64", () => {
    const text = "text\n你好，世界 🌏 «ça»\n";
    const bytes = strToU8(text);
    const back = base64ToBytes(bytesToBase64(bytes))!;
    expect(decodeUtf8(back).text).toBe(text);
    expect(parseImport("csv", back).rows[0].text).toBe("你好，世界 🌏 «ça»");
  });
  it("large file (>1 MB) imports; base64 helper does not overflow the stack", () => {
    const row = "x".repeat(90) + "\n";
    const big = strToU8("text\n" + row.repeat(15000));
    expect(big.length).toBeGreaterThan(1_300_000);
    const b64 = bytesToBase64(big);
    const r = parseImport("csv", base64ToBytes(b64)!);
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(15000);
  });
  it("invalid base64 is rejected", () => {
    expect(base64ToBytes("not base64!!")).toBeNull();
  });
  it("sanitizeFilename strips paths and control chars", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("a\u0000b<c>.csv")).toBe("a_b_c_.csv");
    expect(sanitizeFilename("")).toBe("dataset.txt");
  });
  it("parseDelimited leaves formula-looking text untouched (escaping happens at export)", () => {
    expect(parseDelimited("a\n=1+1\n", ",").records[1][0]).toBe("=1+1");
  });
});

describe("binary formats", () => {
  it("real .xlsx (zip with shared strings, inline strings, sparse cells)", () => {
    const sheet =
      '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2" t="inlineStr"><is><t>你好 &amp; hi</t></is></c></row>' +
      "</sheetData></worksheet>";
    const sst = "<sst><si><t>id</t></si><si><t>text</t></si><si><t>a1</t></si></sst>";
    const zip = zipSync({ "xl/worksheets/sheet1.xml": strToU8(sheet), "xl/sharedStrings.xml": strToU8(sst) });
    const r = parseImport("xlsx", zip);
    expect(r.ok).toBe(true);
    expect(r.rows[0].text).toBe("你好 & hi");
    expect(r.rows[0].id).toBe("a1");
  });
  it("garbage .xlsx gives a specific error, never fake data rows", () => {
    const r = parseImport("xlsx", strToU8("this is not a zip"));
    expect(r.ok).toBe(false);
    expect(r.rows).toHaveLength(0);
    expect(codes(r)).toContain("XLSX_INVALID");
  });
  it("real .docx paragraphs", () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>First &lt;para&gt;</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Second </w:t></w:r><w:r><w:t>para</w:t></w:r></w:p></w:body></w:document>';
    const r = parseImport("docx", zipSync({ "word/document.xml": strToU8(xml) }));
    expect(r.rows.map((x) => x.text)).toEqual(["First <para>", "Second para"]);
  });
  it("PDF without extractable text is an error, not a fake record", () => {
    const r = parseImport("pdf", strToU8("%PDF-1.4 stream compressed binary"));
    expect(r.ok).toBe(false);
    expect(r.rows).toHaveLength(0);
    expect(codes(r)).toContain("PDF_NO_TEXT");
  });
});

describe("json shapes", () => {
  it("accepts {data:[...]} and arrays of strings; flattens nested objects", () => {
    const a = parseImport("json", strToU8('{"data":[{"id":1,"text":"a","meta":{"k":"v"}}]}'));
    expect(a.rows[0]["meta.k"]).toBe("v");
    const b = parseImport("json", strToU8('["one","two"]'));
    expect(b.rows.map((x) => x.text)).toEqual(["one", "two"]);
  });
  it("jsonl: reports every bad line, not just the first", () => {
    const r = parseImport("jsonl", strToU8('{"text":"ok"}\n{bad\n[1,2]\n'));
    expect(r.issues.filter((i) => i.severity === "error").map((i) => i.line)).toEqual([2, 3]);
  });
});

describe("text column guess", () => {
  const csv = (t: string) => parseImport("csv", new TextEncoder().encode(t));
  it("never codes an identifier column; picks the column with the longest text and says so", () => {
    const r = csv("id,comment\nr1,The course pace was too fast for me.\nr2,I liked the weekly quizzes a lot.");
    expect(r.ok).toBe(true);
    expect(r.textColumn).toBe("comment");
    expect(codes(r)).toContain("TEXT_COLUMN_GUESSED");
    expect(csv("student_id,answer_cn\nS1,我觉得这门课很有帮助\nS2,作业太多了").textColumn).toBe("answer_cn");
  });
  it("refuses a file whose columns are only identifiers or single tokens", () => {
    const r = csv("id,label\ns01,POSITIVE\ns02,NEGATIVE");
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("NO_TEXT_COLUMN");
  });
});
