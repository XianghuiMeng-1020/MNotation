/**
 * Dataset importer with explicit validation.
 *
 * Design goals (see docs/INPUT_FORMATS.md):
 *  - Never silently turn a malformed file into data items.
 *  - Every problem is reported with a stable `code`, a human-readable `message`,
 *    and where possible the 1-based `line`/`record` number, affected `field`,
 *    and a `hint` that tells the user how to fix it.
 *  - UTF-8 (with or without BOM) is decoded correctly, including Chinese text.
 *  - No stack traces or internals are returned to callers.
 */
import { unzipSync, strFromU8 } from "fflate";
import type { ParsedData } from "./chunker";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_RECORDS = 50_000;
export const MAX_ITEM_CHARS = 20_000;
export const SUPPORTED_FORMATS = ["csv", "tsv", "json", "jsonl", "txt", "md", "xlsx", "docx", "pdf"] as const;
export type SupportedFormat = (typeof SUPPORTED_FORMATS)[number];

export type ImportIssue = {
  severity: "error" | "warning";
  code: string;
  message: string;
  line?: number;
  record?: number;
  field?: string;
  hint?: string;
  example?: string;
};

export type ImportResult = {
  ok: boolean;
  format: string;
  columns: string[];
  rows: Array<Record<string, string>>;
  issues: ImportIssue[];
  textColumn: string | null;
  stats: { records: number; skippedEmpty: number; bytes: number; hadBom: boolean };
};

export type ImportOptions = {
  textColumn?: string;
  idColumn?: string;
  speakerColumn?: string;
  /** chunk mode, used only to select which validations apply */
  mode?: string;
};

const TEXT_COLUMN_CANDIDATES = ["text", "content", "sentence", "utterance", "message", "essay", "body", "document", "transcript"];

export const EXAMPLES: Record<string, string> = {
  csv: 'id,text\n1,"The policy helped my family."\n2,"I disagree with the new rule."',
  jsonl: '{"id":"1","text":"The policy helped my family."}\n{"id":"2","text":"I disagree with the new rule."}',
  json: '[{"id":"1","text":"The policy helped my family."},{"id":"2","text":"I disagree with the new rule."}]',
  dialogue: 'turn,speaker,text\n1,Teacher,"What did you notice?"\n2,Student,"The numbers did not add up."',
  txt: "The policy helped my family.\nI disagree with the new rule."
};

/** Decode bytes as UTF-8, stripping a BOM. Reports invalid byte sequences. */
export function decodeUtf8(bytes: Uint8Array): { text: string; hadBom: boolean; invalid: boolean } {
  let start = 0;
  let hadBom = false;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
    hadBom = true;
  }
  const body = bytes.subarray(start);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    return { text, hadBom, invalid: false };
  } catch {
    return { text: new TextDecoder("utf-8").decode(body), hadBom, invalid: true };
  }
}

/** Strict base64 -> bytes (chunked; safe for multi-MB input). */
export function base64ToBytes(b64: string): Uint8Array | null {
  const clean = b64.replace(/\s+/g, "");
  if (clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  return btoa(bin);
}

export function sanitizeFilename(name: unknown): string {
  const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f"<>:|?*]/g, "_").replace(/^\.+/, "").slice(0, 120);
  return clean || "dataset.txt";
}

export function detectDelimiter(headerLine: string): string {
  const counts: Record<string, number> = { ",": 0, "\t": 0, ";": 0, "|": 0 };
  let inQuote = false;
  for (const ch of headerLine) {
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && ch in counts) counts[ch]++;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : ",";
}

type CsvTable = { records: string[][]; lines: number[]; error?: ImportIssue };

/** RFC 4180 parser: quoted fields may contain delimiters, quotes ("") and line breaks. */
export function parseDelimited(text: string, delim: string): CsvTable {
  const records: string[][] = [];
  const lines: number[] = [];
  let field = "";
  let row: string[] = [];
  let inQuote = false;
  let line = 1;
  let rowStartLine = 1;
  let fieldStarted = false;
  const endRow = () => {
    row.push(field);
    const blank = row.length === 1 && row[0].trim() === "";
    if (!blank) { records.push(row); lines.push(rowStartLine); }
    row = [];
    field = "";
    fieldStarted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuote = false;
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) { inQuote = true; fieldStarted = true; continue; }
    if (ch === delim) { row.push(field); field = ""; fieldStarted = false; continue; }
    if (ch === "\r") { if (text[i + 1] === "\n") i++; endRow(); line++; rowStartLine = line; continue; }
    if (ch === "\n") { endRow(); line++; rowStartLine = line; continue; }
    field += ch;
    fieldStarted = true;
  }
  if (inQuote) {
    return {
      records, lines,
      error: {
        severity: "error", code: "CSV_UNTERMINATED_QUOTE", line: rowStartLine,
        message: `A quoted field that starts on line ${rowStartLine} is never closed.`,
        hint: 'Every opening double quote needs a closing one. Inside a quoted field write a literal quote as "" (two quotes).',
        example: EXAMPLES.csv
      }
    };
  }
  if (field !== "" || row.length > 0) endRow();
  return { records, lines };
}

function xmlDecode(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function colIndex(ref: string): number {
  const letters = (ref.match(/^[A-Z]+/i)?.[0] ?? "A").toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function issue(i: ImportIssue): ImportIssue { return i; }

function parseXlsx(bytes: Uint8Array, issues: ImportIssue[]): string[][] | null {
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(bytes); } catch {
    issues.push(issue({ severity: "error", code: "XLSX_INVALID", message: "The file is not a valid .xlsx workbook (it could not be unzipped).", hint: "Re-save the sheet as .xlsx from Excel/LibreOffice, or export it as CSV (UTF-8)." }));
    return null;
  }
  const sheetName = Object.keys(files).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
  if (!sheetName) {
    issues.push(issue({ severity: "error", code: "XLSX_NO_SHEET", message: "No worksheet was found in the workbook.", hint: "Export the data as CSV (UTF-8) instead." }));
    return null;
  }
  const shared: string[] = [];
  if (files["xl/sharedStrings.xml"]) {
    const sst = strFromU8(files["xl/sharedStrings.xml"]);
    for (const si of sst.matchAll(/<si[^>]*>([\s\S]*?)<\/si>/g)) {
      shared.push(xmlDecode([...si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
    }
  }
  const sheet = strFromU8(files[sheetName]);
  const out: string[][] = [];
  for (const rowM of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const cM of rowM[1].matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cM[1];
      const inner = cM[2] ?? "";
      const ref = attrs.match(/\br="([A-Z]+\d+)"/i)?.[1];
      const idx = ref ? colIndex(ref) : cells.length;
      let val = "";
      const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      if (/\bt="s"/.test(attrs) && v !== undefined) val = shared[parseInt(v, 10)] ?? "";
      else if (/\bt="inlineStr"/.test(attrs)) val = xmlDecode([...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
      else if (v !== undefined) val = xmlDecode(v);
      while (cells.length < idx) cells.push("");
      cells[idx] = val;
    }
    if (cells.some((c) => c.trim() !== "")) out.push(cells);
  }
  return out;
}

function parseDocx(bytes: Uint8Array, issues: ImportIssue[]): string[] | null {
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(bytes); } catch {
    issues.push(issue({ severity: "error", code: "DOCX_INVALID", message: "The file is not a valid .docx document (it could not be unzipped).", hint: "Re-save as .docx, or export the text as .txt (UTF-8)." }));
    return null;
  }
  const doc = files["word/document.xml"];
  if (!doc) {
    issues.push(issue({ severity: "error", code: "DOCX_NO_BODY", message: "word/document.xml is missing from the .docx file.", hint: "Export as .txt (UTF-8)." }));
    return null;
  }
  const xml = strFromU8(doc);
  const paras: string[] = [];
  for (const p of xml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)) {
    const t = [...p[0].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g)]
      .map((m) => (m[1] !== undefined ? m[1] : " ")).join("");
    const s = xmlDecode(t).trim();
    if (s) paras.push(s);
  }
  return paras;
}

function parsePdf(bytes: Uint8Array, issues: ImportIssue[]): string[] | null {
  const text = new TextDecoder("latin1").decode(bytes);
  const out: string[] = [];
  for (const m of text.matchAll(/\(((?:\\.|[^\\)]){1,2000})\)\s*Tj/g)) {
    const s = m[1].replace(/\\([()\\])/g, "$1").trim();
    if (s.length > 1) out.push(s);
  }
  if (out.length === 0) {
    issues.push(issue({ severity: "error", code: "PDF_NO_TEXT", message: "No extractable text was found in this PDF (it may be scanned, compressed, or image-based).", hint: "Copy the text out of the PDF into a .txt file (UTF-8) and upload that instead." }));
    return null;
  }
  issues.push(issue({ severity: "warning", code: "PDF_BEST_EFFORT", message: "PDF text extraction is best-effort and may miss or reorder text.", hint: "For reproducible results upload a .txt/.csv version of the text." }));
  return out;
}

function pickTextColumn(columns: string[], requested: string | undefined, issues: ImportIssue[], table: Array<Record<string, string>> = []): string | null {
  if (requested) {
    if (columns.includes(requested)) return requested;
    issues.push({
      severity: "error", code: "TEXT_COLUMN_NOT_FOUND", field: requested,
      message: `The configured text column "${requested}" does not exist. Columns found: ${columns.join(", ") || "(none)"}.`,
      hint: "Choose one of the existing column names, or rename the column in your file.",
      example: EXAMPLES.csv
    });
    return null;
  }
  const lower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  for (const cand of TEXT_COLUMN_CANDIDATES) if (lower.has(cand)) return lower.get(cand)!;
  if (columns.length === 1) return columns[0];
  // Guess: never an identifier-like column; among the rest, the one holding the longest text, if any of it reads like text.
  const sample = table.slice(0, 200);
  const values = (c: string) => sample.map((r) => String(r[c] ?? "").trim()).filter(Boolean);
  const idLike = (c: string) => /(^|[_\s-])id$|^id[_\s-]|^(id|uuid|key|code|label|speaker|role)$/i.test(c.trim()) || values(c).every((v) => /^[A-Za-z0-9_.:#/-]{1,24}$/.test(v));
  const avg = (c: string) => { const v = values(c); return v.length ? v.reduce((n, x) => n + x.length, 0) / v.length : 0; };
  const best = columns.filter((c) => !idLike(c)).sort((x, y) => avg(y) - avg(x))[0];
  if (!best) {
    issues.push({
      severity: "error", code: "NO_TEXT_COLUMN", message: `None of the columns (${columns.join(", ")}) looks like the text to code: they hold identifiers or single words.`,
      hint: 'Add a column named "text" that holds the text to code, or choose the text column explicitly.', example: EXAMPLES.csv
    });
    return null;
  }
  issues.push({
    severity: "warning", code: "TEXT_COLUMN_GUESSED", field: best,
    message: `No column named like ${TEXT_COLUMN_CANDIDATES.slice(0, 4).join("/")}…; using "${best}" (the column with the longest text) as the text to code.`,
    hint: 'Check the preview. Naming the column that holds the text "text" avoids the guess.'
  });
  return best;
}

function flatten(obj: Record<string, unknown>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatten(v as Record<string, unknown>, key));
    else if (Array.isArray(v)) out[key] = JSON.stringify(v);
    else out[key] = v === null || v === undefined ? "" : String(v);
  }
  return out;
}

function tableToRows(table: string[][], lines: number[] | null, issues: ImportIssue[]): { columns: string[]; rows: Array<Record<string, string>>; rowLines: number[] } {
  const header = table[0].map((h) => h.trim());
  const columns: string[] = [];
  const seen = new Set<string>();
  header.forEach((h, i) => {
    let name = h;
    if (!name) {
      name = `column_${i + 1}`;
      issues.push({ severity: "warning", code: "EMPTY_HEADER", field: name, line: lines?.[0] ?? 1, message: `Column ${i + 1} has an empty header; it was named "${name}".`, hint: "Give every column a name in the first row." });
    }
    if (seen.has(name)) {
      issues.push({ severity: "error", code: "DUPLICATE_HEADER", field: name, line: lines?.[0] ?? 1, message: `Column name "${name}" appears more than once in the header.`, hint: "Column names must be unique." });
    }
    seen.add(name);
    columns.push(name);
  });
  const rows: Array<Record<string, string>> = [];
  const rowLines: number[] = [];
  table.slice(1).forEach((cells, i) => {
    const line = lines?.[i + 1] ?? i + 2;
    if (cells.length > columns.length && cells.slice(columns.length).some((c) => c.trim() !== "")) {
      issues.push({ severity: "error", code: "TOO_MANY_FIELDS", line, record: i + 1, message: `Line ${line} has ${cells.length} fields but the header has ${columns.length}.`, hint: 'If the text contains commas, wrap the whole field in double quotes, e.g. "Hello, world".', example: EXAMPLES.csv });
    }
    const r: Record<string, string> = {};
    columns.forEach((c, j) => { r[c] = (cells[j] ?? "").trim(); });
    rows.push(r);
    rowLines.push(line);
  });
  return { columns, rows, rowLines };
}

/** Chunk modes that keep each unit inside its parent document (essay coding with full-document context). */
export const DOCUMENT_MODES = ["essay_sentences", "essay_paragraphs"] as const;
export const isDocumentMode = (mode: unknown) => (DOCUMENT_MODES as readonly string[]).includes(String(mode));
export const MAX_DOC_CHARS = 200_000;
const DOC_SEPARATOR = /^\s*-{3,}\s*$/;

/**
 * Plain-text document files: documents are separated by a line containing only "---"; an optional first line
 * "# Title" names the document; paragraphs are separated by blank lines and are preserved.
 */
export function splitDocuments(text: string): Array<{ title: string; text: string; line: number }> {
  const out: Array<{ title: string; text: string; line: number }> = [];
  let buf: string[] = [];
  let start = 1;
  const flush = () => {
    const lines = [...buf];
    while (lines.length && !lines[0].trim()) { lines.shift(); start++; }
    let title = "";
    if (lines.length && /^#\s+/.test(lines[0])) title = lines.shift()!.replace(/^#\s+/, "").trim();
    const body = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (body) out.push({ title, text: body, line: start });
  };
  text.split(/\r?\n/).forEach((ln, i) => {
    if (DOC_SEPARATOR.test(ln)) { flush(); buf = []; start = i + 2; } else buf.push(ln);
  });
  flush();
  return out;
}

export function parseImport(formatRaw: string, bytes: Uint8Array, opts: ImportOptions = {}): ImportResult {
  const format = String(formatRaw ?? "").toLowerCase().replace(/^\./, "");
  const issues: ImportIssue[] = [];
  const result = (columns: string[], rows: Array<Record<string, string>>, textColumn: string | null, skippedEmpty: number, hadBom: boolean): ImportResult => ({
    ok: !issues.some((i) => i.severity === "error"),
    format, columns, rows, issues, textColumn,
    stats: { records: rows.length, skippedEmpty, bytes: bytes.length, hadBom }
  });
  const fail = (i: ImportIssue) => { issues.push(i); return result([], [], null, 0, false); };
  const essay = isDocumentMode(opts.mode);

  if (!(SUPPORTED_FORMATS as readonly string[]).includes(format)) {
    return fail({ severity: "error", code: "UNSUPPORTED_FORMAT", message: `Files of type ".${format || "?"}" are not supported.`, hint: `Supported types: ${SUPPORTED_FORMATS.map((f) => "." + f).join(", ")}.` });
  }
  if (bytes.length === 0) {
    return fail({ severity: "error", code: "EMPTY_FILE", message: "The file is empty (0 bytes).", hint: "Check that the file was saved correctly before uploading.", example: EXAMPLES.csv });
  }
  if (bytes.length > MAX_UPLOAD_BYTES) {
    return fail({ severity: "error", code: "FILE_TOO_LARGE", message: `The file is ${(bytes.length / 1048576).toFixed(1)} MB; the limit is ${MAX_UPLOAD_BYTES / 1048576} MB.`, hint: "Split the file into several smaller files." });
  }

  let table: Array<Record<string, string>> = [];
  let columns: string[] = [];
  let rowLines: number[] = [];
  let hadBom = false;

  if (format === "csv" || format === "tsv") {
    const dec = decodeUtf8(bytes);
    hadBom = dec.hadBom;
    if (dec.invalid) issues.push({ severity: "warning", code: "INVALID_UTF8", message: "The file contains bytes that are not valid UTF-8; some characters were replaced.", hint: 'Re-save as "CSV UTF-8" (Excel: Save As → CSV UTF-8).' });
    const firstLine = dec.text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
    const delim = format === "tsv" ? "\t" : detectDelimiter(firstLine);
    const t = parseDelimited(dec.text, delim);
    if (t.error) issues.push(t.error);
    if (t.records.length === 0) return fail({ severity: "error", code: "NO_RECORDS", message: "The file has no header row.", hint: "The first row must contain column names.", example: EXAMPLES.csv });
    const tr = tableToRows(t.records, t.lines, issues);
    columns = tr.columns; table = tr.rows; rowLines = tr.rowLines;
  } else if (format === "jsonl") {
    const dec = decodeUtf8(bytes);
    hadBom = dec.hadBom;
    const lineNos: number[] = [];
    const rows: Array<Record<string, string>> = [];
    dec.text.split(/\r?\n/).forEach((ln, i) => {
      if (!ln.trim()) return;
      try {
        const obj = JSON.parse(ln);
        if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
          if (typeof obj === "string") { rows.push({ text: obj }); lineNos.push(i + 1); return; }
          issues.push({ severity: "error", code: "JSONL_NOT_OBJECT", line: i + 1, message: `Line ${i + 1} is valid JSON but is not an object.`, hint: "Each line must be one JSON object like {\"id\":\"1\",\"text\":\"...\"}.", example: EXAMPLES.jsonl });
          return;
        }
        rows.push(flatten(obj as Record<string, unknown>)); lineNos.push(i + 1);
      } catch (e) {
        issues.push({ severity: "error", code: "JSONL_PARSE_ERROR", line: i + 1, message: `Line ${i + 1} is not valid JSON${e instanceof SyntaxError ? ` (${e.message.slice(0, 80)})` : ""}.`, hint: "JSON Lines needs exactly one complete JSON object per line, with double-quoted keys and strings.", example: EXAMPLES.jsonl });
      }
    });
    columns = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
    table = rows; rowLines = lineNos;
  } else if (format === "json") {
    const dec = decodeUtf8(bytes);
    hadBom = dec.hadBom;
    let parsed: unknown;
    try { parsed = JSON.parse(dec.text); } catch (e) {
      return fail({ severity: "error", code: "JSON_PARSE_ERROR", message: `The file is not valid JSON${e instanceof SyntaxError ? ` (${e.message.slice(0, 100)})` : ""}.`, hint: "Use a JSON array of objects. For one-object-per-line files use the .jsonl extension.", example: EXAMPLES.json });
    }
    let arr: unknown[] | null = null;
    if (Array.isArray(parsed)) arr = parsed;
    else if (parsed && typeof parsed === "object") {
      for (const k of ["data", "items", "records", "rows"]) {
        const v = (parsed as Record<string, unknown>)[k];
        if (Array.isArray(v)) { arr = v; break; }
      }
    }
    if (!arr) return fail({ severity: "error", code: "JSON_NOT_ARRAY", message: "Top-level JSON must be an array of records (or an object with a data/items/records array).", hint: "Wrap your records in [ ... ].", example: EXAMPLES.json });
    const rows: Array<Record<string, string>> = [];
    arr.forEach((r, i) => {
      if (typeof r === "string") rows.push({ text: r });
      else if (r && typeof r === "object" && !Array.isArray(r)) rows.push(flatten(r as Record<string, unknown>));
      else issues.push({ severity: "error", code: "JSON_RECORD_NOT_OBJECT", record: i + 1, message: `Record ${i + 1} is not an object or string.`, hint: "Every array element must be an object like {\"id\":\"1\",\"text\":\"...\"}.", example: EXAMPLES.json });
      rowLines.push(i + 1);
    });
    columns = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
    table = rows;
  } else if ((format === "txt" || format === "md") && essay) {
    const dec = decodeUtf8(bytes);
    hadBom = dec.hadBom;
    if (dec.invalid) issues.push({ severity: "warning", code: "INVALID_UTF8", message: "The file contains bytes that are not valid UTF-8; some characters were replaced.", hint: "Re-save the file as UTF-8." });
    columns = ["doc_id", "title", "text"];
    const docs = splitDocuments(dec.text);
    docs.forEach((d, i) => { table.push({ doc_id: `doc_${i + 1}`, title: d.title, text: d.text }); rowLines.push(d.line); });
  } else if (format === "txt" || format === "md") {
    const dec = decodeUtf8(bytes);
    hadBom = dec.hadBom;
    if (dec.invalid) issues.push({ severity: "warning", code: "INVALID_UTF8", message: "The file contains bytes that are not valid UTF-8; some characters were replaced.", hint: "Re-save the file as UTF-8." });
    const lines = dec.text.split(/\r?\n/);
    columns = ["text"];
    lines.forEach((ln, i) => { if (ln.trim()) { table.push({ text: ln.trim() }); rowLines.push(i + 1); } });
  } else if (format === "xlsx") {
    const grid = parseXlsx(bytes, issues);
    if (!grid) return result([], [], null, 0, false);
    if (grid.length === 0) return fail({ severity: "error", code: "NO_RECORDS", message: "The first worksheet is empty.", hint: "Put column names in row 1 and records below." });
    const tr = tableToRows(grid, null, issues);
    columns = tr.columns; table = tr.rows; rowLines = tr.rowLines;
  } else if (format === "docx" || format === "pdf") {
    const paras = format === "docx" ? parseDocx(bytes, issues) : parsePdf(bytes, issues);
    if (!paras) return result([], [], null, 0, false);
    if (essay) {
      columns = ["doc_id", "title", "text"];
      table = [{ doc_id: "doc_1", title: "", text: paras.join("\n\n") }];
      rowLines = [1];
    } else {
      columns = ["text"];
      table = paras.map((p) => ({ text: p }));
      rowLines = paras.map((_, i) => i + 1);
    }
  }

  if (issues.some((i) => i.severity === "error") && table.length === 0) return result(columns, [], null, 0, hadBom);

  const textColumn = pickTextColumn(columns, opts.textColumn, issues, table);
  if (!textColumn) return result(columns, table, null, 0, hadBom);

  if (opts.idColumn) {
    if (!columns.includes(opts.idColumn)) {
      issues.push({ severity: "error", code: "ID_COLUMN_NOT_FOUND", field: opts.idColumn, message: `The configured ID column "${opts.idColumn}" does not exist. Columns found: ${columns.join(", ")}.`, hint: "Pick an existing column or leave the ID column empty." });
    } else {
      const seen = new Map<string, number>();
      table.forEach((r, i) => {
        const id = (r[opts.idColumn!] ?? "").trim();
        const ln = rowLines[i] ?? i + 1;
        if (id === "") issues.push({ severity: "error", code: "MISSING_ID", field: opts.idColumn, line: ln, record: i + 1, message: `Record ${i + 1} (line ${ln}) has an empty "${opts.idColumn}".`, hint: "Every record needs a unique identifier." });
        else if (seen.has(id)) issues.push({ severity: "error", code: "DUPLICATE_ID", field: opts.idColumn, line: ln, record: i + 1, message: `Duplicate ${opts.idColumn} "${id}" on line ${ln} (first seen on line ${seen.get(id)}).`, hint: "Identifiers must be unique within a file." });
        else seen.set(id, ln);
      });
    }
  }
  if (opts.speakerColumn && !columns.includes(opts.speakerColumn)) {
    issues.push({ severity: "error", code: "SPEAKER_COLUMN_NOT_FOUND", field: opts.speakerColumn, message: `The configured speaker column "${opts.speakerColumn}" does not exist. Columns found: ${columns.join(", ")}.`, hint: "Choose an existing column, or leave the speaker column empty.", example: EXAMPLES.dialogue });
  }

  // Record-level validation of the text column.
  const valid: Array<Record<string, string>> = [];
  let skipped = 0;
  table.forEach((r, i) => {
    const ln = rowLines[i] ?? i + 1;
    const txt = (r[textColumn] ?? "").trim();
    if (txt === "") {
      skipped++;
      if (skipped <= 5) issues.push({ severity: "warning", code: "EMPTY_TEXT", field: textColumn, line: ln, record: i + 1, message: `Record ${i + 1} (line ${ln}) has no text in "${textColumn}" and was skipped.` });
      return;
    }
    const limit = essay ? MAX_DOC_CHARS : MAX_ITEM_CHARS;
    if (txt.length > limit) {
      issues.push({ severity: "error", code: "TEXT_TOO_LONG", field: textColumn, line: ln, record: i + 1, message: `Record ${i + 1} (line ${ln}) has ${txt.length} characters; the limit is ${limit}${essay ? " per document" : ""}.`, hint: essay ? "Split the document into several documents." : 'For long documents use a "document" chunking mode (e.g. essay_sentences) on a .txt file.' });
      return;
    }
    valid.push(r);
  });
  if (skipped > 5) issues.push({ severity: "warning", code: "EMPTY_TEXT_MORE", message: `${skipped - 5} further empty records were also skipped (${skipped} in total).` });
  if (valid.length === 0 && !issues.some((i) => i.severity === "error")) {
    issues.push({ severity: "error", code: "NO_VALID_RECORDS", message: "The file contains no records with text to code.", hint: `Check that the "${textColumn}" column is filled in.`, example: EXAMPLES.csv });
  }
  if (valid.length > MAX_RECORDS) {
    issues.push({ severity: "error", code: "TOO_MANY_RECORDS", message: `The file has ${valid.length} records; the limit is ${MAX_RECORDS}.`, hint: "Split the file." });
  }
  // Control characters are removed silently-but-reported (they break CSV exports and renderers).
  // eslint-disable-next-line no-control-regex
  const ctrl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
  if (valid.some((r) => ctrl.test(r[textColumn]))) {
    issues.push({ severity: "warning", code: "CONTROL_CHARS", message: "Some records contained control characters, which were removed." });
    valid.forEach((r) => { r[textColumn] = r[textColumn].replace(new RegExp(ctrl.source, "g"), ""); });
  }
  return result(columns, valid, textColumn, skipped, hadBom);
}

export function toParsedData(r: ImportResult): ParsedData {
  return { columns: r.columns, rows: r.rows };
}
