import { useRef, useState } from "react";
import { useI18n } from "../lib/i18n";
import { parseImport, bytesToBase64, MAX_UPLOAD_BYTES, SUPPORTED_FORMATS, type ImportResult } from "../../../../workers/api/src/importer";
import { ImportIssues } from "./ImportIssues";

type Props = {
  onSelected: (file: File | null, base64: string, format: string, result: ImportResult | null) => void;
  disabled?: boolean;
};

const ACCEPTED = SUPPORTED_FORMATS.map((f) => `.${f}`).join(",");

export function DataUploader({ onSelected, disabled }: Props) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [selectedName, setSelectedName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);

  /** Process raw bytes (shared by file selection and "use example"). */
  const processBytes = (bytes: Uint8Array, name: string, file: File | null) => {
    const ext = name.split(".").pop()?.toLowerCase() ?? "txt";
    if (bytes.length > MAX_UPLOAD_BYTES) {
      setResult(null);
      setError(t("import.tooBig", { size: (bytes.length / 1048576).toFixed(1) }));
      onSelected(null, "", ext, null);
      return;
    }
    const parsed = parseImport(ext, bytes, {});
    setSelectedName(name);
    setResult(parsed);
    // Column-configuration errors are resolved in the next step; structural errors block here.
    const structural = parsed.issues.some(
      (i) => i.severity === "error" && !["TEXT_COLUMN_NOT_FOUND", "ID_COLUMN_NOT_FOUND", "SPEAKER_COLUMN_NOT_FOUND"].includes(i.code)
    );
    onSelected(structural ? null : file, structural ? "" : bytesToBase64(bytes), ext, parsed);
  };

  const processFile = async (file: File) => {
    setLoading(true);
    setError("");
    setResult(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      processBytes(bytes, file.name, file);
    } catch (e) {
      const reason = e instanceof Error ? e.message : "unknown";
      setError(t("import.readFailed", { reason }));
      onSelected(null, "", "", null);
    } finally {
      setLoading(false);
    }
  };

  const loadExample = async (path: string) => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/examples/${path}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const name = path.split("/").pop() ?? path;
      processBytes(bytes, name, new File([bytes as BlobPart], name));
    } catch (e) {
      setError(t("import.readFailed", { reason: e instanceof Error ? e.message : "unknown" }));
    } finally {
      setLoading(false);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void processFile(file);
    e.target.value = ""; // allow re-selecting the same corrected file
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void processFile(file);
  };

  const ok = result?.ok;
  const examples: Array<[string, string]> = [
    ["sentence_example.csv", t("import.example.sentence")],
    ["dialogue_example.csv", t("import.example.dialogue")],
    ["generic_example.json", t("import.example.generic")],
    ["essays_example.txt", t("import.example.essays")],
    ["essays_example.csv", t("import.example.essaysCsv")],
    ["essay_full_context_example.txt", t("import.example.essay")]
  ];

  return (
    <div className="card">
      <h3 style={{ marginBottom: "1rem" }}>{t("upload.title")}</h3>
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-label={t("upload.dragDrop")}
        onClick={() => !disabled && !loading && inputRef.current?.click()}
        onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && !disabled && !loading) { e.preventDefault(); inputRef.current?.click(); } }}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        style={{
          border: `2px dashed ${dragging ? "var(--accent)" : "var(--border-color)"}`,
          borderRadius: "12px",
          padding: "2rem",
          textAlign: "center",
          cursor: disabled || loading ? "not-allowed" : "pointer",
          background: dragging ? "rgba(99,102,241,0.05)" : "var(--surface-raised)",
          opacity: disabled ? 0.5 : 1
        }}
      >
        <div style={{ fontSize: "2.5rem", marginBottom: "0.5rem" }} aria-hidden>📂</div>
        {loading ? (
          <p style={{ color: "var(--text-muted)" }}>{t("import.checking")}</p>
        ) : selectedName ? (
          <p style={{ fontWeight: 600, color: ok ? "var(--accent)" : "#ef4444" }} data-testid="upload-selected">
            {ok ? "✓" : "✗"} {selectedName}
          </p>
        ) : (
          <>
            <p style={{ fontWeight: 500 }}>{t("upload.dragDrop")}</p>
            <p style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>{t("upload.supportedFormats")}</p>
          </>
        )}
      </div>
      <input
        ref={inputRef}
        data-testid="upload-input"
        type="file"
        accept={ACCEPTED}
        onChange={handleChange}
        style={{ display: "none" }}
      />
      {error && <div className="error-box" role="alert" style={{ marginTop: "0.75rem" }}>{error}</div>}
      {result && (
        <div style={{ marginTop: "0.75rem" }} data-testid="import-result">
          {ok ? (
            <p style={{ color: "var(--accent)", fontWeight: 600 }}>{t(result.issues.some((i) => i.severity === "warning") ? "import.okWarnings" : "import.ok", { n: result.stats.records })}</p>
          ) : (
            <p style={{ color: "#ef4444", fontWeight: 600 }}>{t("import.failed")}</p>
          )}
          <ImportIssues issues={result.issues} />
        </div>
      )}
      <div style={{ marginTop: "1rem", fontSize: "0.85rem" }}>
        <strong>{t("import.examples")}:</strong>{" "}
        {examples.map(([path, label]) => (
          <span key={path} style={{ marginRight: 12, display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: 4, maxWidth: "100%" }}>
            <a href={`/examples/${path}`} download>{label}</a>{" "}
            <button type="button" className="btn" style={{ padding: "0 6px", fontSize: "0.75rem" }} disabled={disabled || loading} onClick={() => void loadExample(path)}>
              {t("import.useExample")}
            </button>
          </span>
        ))}
        <a href="/examples/codebook_example.json" download>{t("import.example.codebook")}</a>
      </div>
    </div>
  );
}
