import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChunkingPreview, type ChunkConfig } from "../../components/ChunkingPreview";
import { CodingSchemeEditor, type CodeLabel } from "../../components/CodingSchemeEditor";
import { DataUploader } from "../../components/DataUploader";
import { api, describeApiError } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { ImportResult } from "../../../../../workers/api/src/importer";
import { ImportGuide } from "../../components/ImportGuide";

const TOTAL_STEPS = 8;

const STEP_LABELS = [
  "wizard.step1", "wizard.step2", "wizard.step3", "wizard.step4",
  "wizard.step5", "wizard.step6", "wizard.step7", "wizard.step8"
] as const;

export function CreateProjectPage() {
  const { t } = useI18n();
  const nav = useNavigate();
  const [step, setStep] = useState(1);
  const [creating, setCreating] = useState(false);
  const [issuedInvites, setIssuedInvites] = useState<{ projectId: string; codes: Array<{ email: string; activation_token: string }> } | null>(null);
  const [error, setError] = useState("");

  // Form state
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [dataType, setDataType] = useState("sentence");
  const [chunkConfig, setChunkConfig] = useState<ChunkConfig>({ mode: "row_per_item" });
  const [codes, setCodes] = useState<CodeLabel[]>([]);
  const [codebookMsg, setCodebookMsg] = useState("");
  const [emails, setEmails] = useState("");
  // File state
  const [fileBase64, setFileBase64] = useState("");
  const [fileName, setFileName] = useState("");
  const [fileFormat, setFileFormat] = useState("txt");
  const [previewCols, setPreviewCols] = useState<string[]>([]);
  const [previewRows, setPreviewRows] = useState<Record<string, string>[]>([]);

  const canNext = () => {
    if (step === 1) return name.trim().length > 0;
    if (step === 3) return fileBase64.length > 0;
    if (step === 5) return codes.filter((c) => c.code.trim()).length >= 2;
    return true;
  };

  /** Accepts `[{code, description}]` or `{labels: [...]}` (the format of examples/codebook_example.json and of GET /coding-scheme). */
  const loadCodebook = (data: unknown) => {
    const list = Array.isArray(data) ? data : Array.isArray((data as any)?.labels) ? (data as any).labels : null;
    const parsed: CodeLabel[] = (list ?? [])
      .filter((x: any) => x && typeof x.code === "string" && x.code.trim())
      .map((x: any) => ({ code: String(x.code).trim(), description: String(x.description ?? "") }));
    if (parsed.length < 2) { setCodebookMsg(t("wizard.codebookInvalid")); return; }
    setCodes(parsed);
    setCodebookMsg(t("wizard.codebookLoaded", { n: String(parsed.length) }));
  };

  const handleFileSelected = (file: File | null, base64: string, format: string, result: ImportResult | null) => {
    setFileBase64(base64);
    setFileName(file?.name ?? "");
    setFileFormat(format || "txt");
    setPreviewCols(result?.columns ?? []);
    setPreviewRows((result?.rows ?? []).slice(0, 20));
    if (result?.ok && result.textColumn) {
      const speaker = (result.columns ?? []).find((c) => /^(speaker|role)$/i.test(c.trim()));
      setChunkConfig((c) => ({
        ...c,
        text_column: c.text_column ?? result.textColumn ?? undefined,
        ...(dataType === "dialogue" && speaker && !c.speaker_column ? { speaker_column: speaker } : {})
      }));
    }
  };

  const create = async () => {
    setCreating(true);
    setError("");
    try {
      const warnings: string[] = [];
      const res = await api.createProject({
        name,
        description,
        data_type: dataType,
        granularity: chunkConfig.mode,
        coding_scheme: codes,
        invite_emails: emails.split(",").map((x) => x.trim()).filter(Boolean)
      }) as any;
      const projectId = res.project_id;

      // Upload dataset if provided
      if (fileBase64 && fileName) {
        try {
          const dsRes = await api.uploadDataset(projectId, {
            filename: fileName,
            file_format: fileFormat,
            content_base64: fileBase64
          }) as any;
          const datasetId = dsRes.dataset_id;
          await api.configureDataset(projectId, datasetId, chunkConfig);
          await api.processDataset(projectId, datasetId);
        } catch (e) {
          warnings.push(t("import.createdNoData", { msg: describeApiError(e) }));
        }
      }

      // Set coding scheme if provided
      if (codes.length > 0) {
        try {
          await api.setCodingScheme(projectId, { labels: codes, change_note: "Initial coding scheme" });
        } catch {
          warnings.push(t("wizard.warnScheme"));
        }
      }

      // Generate assignments
      try {
        await api.generateAssignments(projectId);
      } catch {
        warnings.push(t("wizard.warnAssignments"));
      }

      if (warnings.length > 0) {
        window.alert(warnings.join("\n"));
      }

      const codesIssued = ((res.invitations ?? []) as Array<{ email?: string; activation_token?: string }>)
        .filter((i): i is { email: string; activation_token: string } => !!i.email && !!i.activation_token);
      if (codesIssued.length > 0) {
        setIssuedInvites({ projectId, codes: codesIssued });
        return;
      }
      nav(`/projects/${projectId}`);
    } catch (e: any) {
      setError(describeApiError(e) || t("common.error"));
    } finally {
      setCreating(false);
    }
  };

  const DATA_TYPE_OPTIONS = [
    { value: "sentence", icon: "📝", label: t("projects.dataType.sentence"), hint: t("wizard.typeHint.sentence") },
    { value: "document", icon: "📄", label: t("projects.dataType.document"), hint: t("wizard.typeHint.document") },
    { value: "dialogue", icon: "💬", label: t("projects.dataType.dialogue"), hint: t("wizard.typeHint.dialogue") },
    { value: "generic", icon: "🔤", label: t("projects.dataType.generic"), hint: t("wizard.typeHint.generic") },
  ];

  if (issuedInvites) {
    return (
      <div className="page" style={{ maxWidth: "700px", margin: "0 auto" }} data-testid="activation-codes">
        <h1>{t("wizard.activationCodes")}</h1>
        {issuedInvites.codes.map((c) => (
          <pre key={c.email} data-testid="activation-token" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{c.email}{"\n"}{c.activation_token}</pre>
        ))}
        <button className="btn primary" data-testid="activation-continue" onClick={() => nav(`/projects/${issuedInvites.projectId}`)}>{t("common.next")}</button>
      </div>
    );
  }

  return (
    <div className="page" style={{ maxWidth: "700px", margin: "0 auto" }}>
      {/* Header */}
      <div style={{ marginBottom: "1.5rem" }}>
        <h1 style={{ margin: "0 0 0.5rem" }}>{t("projects.new")}</h1>
        {/* Step indicator */}
        <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
          {Array.from({ length: TOTAL_STEPS }, (_, i) => (
            <div
              key={i}
              style={{
                flex: 1,
                height: "4px",
                borderRadius: "2px",
                background: i + 1 <= step ? "var(--accent)" : "var(--border-color)",
                transition: "background 0.3s"
              }}
            />
          ))}
        </div>
        <div style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginTop: "0.4rem" }}>
          {t(STEP_LABELS[step - 1])} ({step}/{TOTAL_STEPS})
        </div>
      </div>

      {/* Step 1: Project Info */}
      {step === 1 && (
        <div className="card animate-pageIn">
          <h2>{t("wizard.step1")}</h2>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
            <div>
              <label style={{ fontWeight: 500, display: "block", marginBottom: "0.3rem" }}>{t("wizard.projectName")} *</label>
              <input data-testid="wiz-name" className="input" placeholder={t("wizard.projectNamePlaceholder")} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </div>
            <div>
              <label style={{ fontWeight: 500, display: "block", marginBottom: "0.3rem" }}>{t("wizard.projectDescription")}</label>
              <textarea className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>
          </div>
        </div>
      )}

      {/* Step 2: Data Type */}
      {step === 2 && (
        <div className="card animate-pageIn">
          <h2>{t("wizard.step2")}</h2>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
            {DATA_TYPE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-testid={`wiz-type-${opt.value}`}
                onClick={() => { setDataType(opt.value); setChunkConfig((c) => ({ ...c, mode: opt.value === "document" ? "essay_sentences" : opt.value === "dialogue" ? "dialogue_turns" : c.mode.startsWith("essay_") || c.mode === "dialogue_turns" ? "row_per_item" : c.mode })); }}
                aria-pressed={dataType === opt.value}
                style={{
                  padding: "1.25rem",
                  borderRadius: "10px",
                  border: `2px solid ${dataType === opt.value ? "var(--accent)" : "var(--border-color)"}`,
                  cursor: "pointer",
                  textAlign: "center",
                  background: dataType === opt.value ? "rgba(99,102,241,0.05)" : "transparent",
                  transition: "all 0.2s",
                  appearance: "none"
                }}
              >
                <div style={{ fontSize: "2rem", marginBottom: "0.4rem" }}>{opt.icon}</div>
                <div style={{ fontWeight: 600, fontSize: "0.95rem", color: "var(--text-primary)" }}>{opt.label}</div>
                <div style={{ fontSize: "0.78rem", marginTop: "0.3rem", color: "var(--text-secondary)" }}>{opt.hint}</div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Step 3: Upload Data */}
      {step === 3 && (
        <div className="animate-pageIn">
          <ImportGuide dataType={dataType} />
          <DataUploader onSelected={handleFileSelected} />
          {fileName && (
            <div className="card" style={{ marginTop: "1rem" }}>
              <p style={{ margin: 0 }}>
                <strong>{t("upload.file")}:</strong> {fileName} ({fileFormat.toUpperCase()})
              </p>
            </div>
          )}
        </div>
      )}

      {/* Step 4: Configure Chunking */}
      {step === 4 && (
        <div className="animate-pageIn">
          <ChunkingPreview
            config={chunkConfig}
            onChange={setChunkConfig}
            columns={previewCols}
            preview={previewRows}
          />
        </div>
      )}

      {/* Step 5: Coding Scheme */}
      {step === 5 && (
        <div className="animate-pageIn">
          <div className="card" style={{ marginBottom: "0.75rem" }}>
            <p style={{ margin: "0 0 0.6rem" }}>{t("wizard.codebookIntro")}</p>
            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
              <button type="button" className="btn sm" data-testid="wiz-example-codebook" onClick={async () => {
                try { loadCodebook(await (await fetch("/examples/codebook_example.json")).json()); } catch { setCodebookMsg(t("wizard.codebookInvalid")); }
              }}>{t("wizard.codebookExample")}</button>
              <label className="btn sm" style={{ cursor: "pointer" }}>
                {t("wizard.codebookImport")}
                <input type="file" accept=".json,application/json" style={{ display: "none" }} onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (!f) return;
                  try { loadCodebook(JSON.parse(await f.text())); } catch { setCodebookMsg(t("wizard.codebookInvalid")); }
                }} />
              </label>
              {codebookMsg && <span role="status" style={{ fontSize: "0.85rem" }}>{codebookMsg}</span>}
            </div>
          </div>
          <CodingSchemeEditor value={codes} onChange={setCodes} />
          {codes.filter((c) => c.code.trim()).length < 2 && (
            <p data-testid="wiz-scheme-needed" style={{ fontSize: "0.85rem", color: "var(--text-secondary)" }}>{t("wizard.codebookNeedTwo")}</p>
          )}
        </div>
      )}

      {/* Step 6: Labeling Mode */}
      {step === 6 && (
        <div className="card animate-pageIn">
          <h2>{t("wizard.step6")}</h2>
          <ol style={{ margin: 0, paddingLeft: "1.2rem", display: "flex", flexDirection: "column", gap: "0.6rem", lineHeight: 1.55 }}>
            <li>{t("wizard.flow.phase1")}</li>
            <li>{t("wizard.flow.phase2")}</li>
            <li>{t("wizard.flow.export")}</li>
          </ol>
        </div>
      )}

      {/* Step 7: Invite Team */}
      {step === 7 && (
        <div className="card animate-pageIn">
          <h2>{t("wizard.step7")}</h2>
          <p style={{ color: "var(--text-muted)", fontSize: "0.88rem", marginBottom: "1rem" }}>
            {t("wizard.inviteCoders")}
          </p>
          <textarea
            className="input"
            rows={4}
            placeholder={t("wizard.invitePlaceholder")}
            value={emails}
            onChange={(e) => setEmails(e.target.value)}
          />
        </div>
      )}

      {/* Step 8: Review & Create */}
      {step === 8 && (
        <div className="card animate-pageIn">
          <h2>{t("wizard.step8")}</h2>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.6rem", fontSize: "0.9rem" }}>
            {[
              { label: t("common.name"), value: name },
              { label: t("projects.dataType"), value: t(`projects.dataType.${dataType}` as any) },
              { label: t("wizard.step3"), value: fileName || t("common.none") },
              { label: t("chunk.mode"), value: t(`chunk.mode.${chunkConfig.mode}` as any) },
              { label: t("settings.scheme"), value: codes.length > 0 ? codes.map((c) => c.code).join(", ") : t("common.none") },
              { label: t("wizard.step7"), value: emails || t("common.none") },
            ].map(({ label, value }) => (
              <div key={label} style={{ display: "flex", gap: "0.5rem" }}>
                <span style={{ color: "var(--text-muted)", minWidth: "120px" }}>{label}:</span>
                <span style={{ fontWeight: 500 }}>{value}</span>
              </div>
            ))}
          </div>
          {error && <p style={{ color: "#ef4444", marginTop: "1rem" }}>{error}</p>}
        </div>
      )}

      {/* Navigation buttons */}
      <div style={{ display: "flex", justifyContent: "space-between", marginTop: "1.25rem" }}>
        <button
          className="btn"
          onClick={() => setStep((s) => Math.max(1, s - 1))}
          disabled={step === 1}
        >
          ← {t("common.back")}
        </button>
        {step < TOTAL_STEPS ? (
          <button
            className="btn primary"
            data-testid="wiz-next"
            onClick={() => setStep((s) => Math.min(TOTAL_STEPS, s + 1))}
            disabled={!canNext()}
          >
            {t("common.next")} →
          </button>
        ) : (
          <button
            className="btn primary"
            data-testid="wiz-create"
            onClick={create}
            disabled={creating || !name.trim()}
          >
            {creating ? t("common.loading") : t("wizard.createAndLaunch")}
          </button>
        )}
      </div>
    </div>
  );
}
