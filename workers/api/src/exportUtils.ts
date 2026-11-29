/** Normalize DB row values for Arrow JSON table (no nested objects / bigint issues). */
export function normalizeExportRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) {
      out[k] = null;
    } else if (typeof v === "bigint") {
      out[k] = v.toString();
    } else if (typeof v === "object") {
      out[k] = JSON.stringify(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * CSV cell serializer (RFC 4180) with spreadsheet-formula neutralisation.
 * Strings starting with = + - @ TAB or CR are prefixed with a single quote so that Excel/LibreOffice
 * treat them as text (OWASP "CSV injection"). Numbers are written as-is.
 */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
