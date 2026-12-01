import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, describeApiError, type EdAlParamsBody, type Phase2Settings, type Phase2State } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import dataDictionary from "../../../../../docs/DATA_DICTIONARY.md?raw";

const TRANSITIONS = ["initial_agreement_retained", "alignment_after_disagreement", "initial_human_label_retained", "alternative_label_selected", "departure_after_agreement"];
const TRANSITION_COLOR: Record<string, string> = {
  initial_agreement_retained: "#10b981",
  alignment_after_disagreement: "#6366f1",
  initial_human_label_retained: "#f59e0b",
  alternative_label_selected: "#8b5cf6",
  departure_after_agreement: "#ef4444"
};
const INDEPENDENCE = ["before_first_ai_exposure", "no_ai_exposure_recorded", "after_first_ai_exposure", "unverified_legacy"];
const INDEPENDENCE_COLOR: Record<string, string> = {
  before_first_ai_exposure: "#10b981",
  no_ai_exposure_recorded: "#94a3b8",
  after_first_ai_exposure: "#ef4444",
  unverified_legacy: "#f59e0b"
};

/** A single number-first stat tile. `valueTestId` is kept on its own bare text node so Playwright's
 *  toHaveText(exact number) assertions used by the existing regression suite keep matching. */
function StatTile({ label, value, valueTestId, accent }: { label: string; value: React.ReactNode; valueTestId?: string; accent?: string }) {
  return (
    <div className="metric-card" style={accent ? { borderLeft: `3px solid ${accent}` } : undefined}>
      <div className="metric-label">{label}</div>
      <div className="metric-value">{valueTestId ? <strong data-testid={valueTestId}>{value}</strong> : value}</div>
    </div>
  );
}

/** A labelled horizontal bar showing `value` as a share of `total` (the sum of every category in the
 *  same breakdown group — e.g. all five transition counts, or all four independence counts). The bar
 *  width and the small percent label both come from this per-group total, never from the single
 *  largest category, so "100% of the bar" never misleadingly means "100% of all decisions". When
 *  `total` is 0 the share is mathematically undefined, so a plain "—" is shown instead of a fabricated
 *  0%. The exact observed count always stays in its own plain text node (tests read `.toHaveText`)
 *  so the decorative bar/percent can never affect what is asserted. */
function BreakdownRow({ label, value, total, color, testId }: { label: string; value: number; total: number; color: string; testId?: string }) {
  const pct = total > 0 ? Math.round((value / total) * 100) : null;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 70px minmax(56px, auto)", alignItems: "center", gap: 10, padding: "6px 0" }}>
      <span style={{ minWidth: 0, fontSize: 13, color: "var(--color-text-secondary)", overflowWrap: "anywhere" }}>{label}</span>
      <span style={{ height: 8, borderRadius: 4, background: "var(--color-border-solid)", overflow: "hidden" }}>
        <span style={{ display: "block", height: "100%", width: `${pct ?? 0}%`, background: color, borderRadius: 4, transition: "width .4s ease" }} />
      </span>
      <span style={{ display: "flex", gap: 6, alignItems: "baseline", justifyContent: "flex-end", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
        <strong data-testid={testId} style={{ textAlign: "right" }}>{value}</strong>
        <span className="muted" style={{ fontSize: 11 }}>{pct == null ? "—" : `${pct}%`}</span>
      </span>
    </div>
  );
}

/** `docs/DATA_DICTIONARY.md` is one two-column Markdown table plus a heading and notes; render just that, code spans as code. */
function withCode(text: string) {
  return text.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}
function DataDictionary({ md }: { md: string }) {
  const lines = md.split("\n").map((l) => l.trim()).filter(Boolean);
  const rows = lines.filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l)).map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  const [head, ...body] = rows;
  return (
    <div style={{ fontSize: 13 }}>
      {lines.filter((l) => !l.startsWith("|")).map((l, i) => (l.startsWith("#") ? <p key={i}><strong>{withCode(l.replace(/^#+\s*/, ""))}</strong></p> : <p key={i}>{withCode(l)}</p>))}
      <table className="data-dictionary-table">
        <thead><tr>{head?.map((c, i) => <th key={i}>{withCode(c)}</th>)}</tr></thead>
        <tbody>{body.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{withCode(c)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Phase2AdminPage() {
  const { projectId = "" } = useParams();
  const { t } = useI18n();
  const [state, setState] = useState<Phase2State | null>(null);
  const [dash, setDash] = useState<any>(null);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [liveConfigured, setLiveConfigured] = useState<boolean | null>(null);
  useEffect(() => {
    api.pingLlm().then((r: any) => setLiveConfigured(Boolean(r?.qwen || r?.openai || r?.custom) && !r?.force_mock)).catch(() => setLiveConfigured(null));
  }, []);
  const [gen, setGen] = useState<string>("");
  const [exp, setExp] = useState<{ includeText: boolean; identify: boolean }>({ includeText: false, identify: false });

  const load = useCallback(async () => {
    try {
      const st = await api.getPhase2State(projectId);
      setState(st);
      setDash(await api.getPhase2Dashboard(projectId));
      setErr("");
    } catch (e) { setErr(describeApiError(e)); }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  const setSetting = async (patch: Partial<Phase2Settings>) => {
    setState((st) => (st ? { ...st, settings: { ...st.settings, ...patch } } : st));
    try { await api.setPhase2Settings(projectId, patch); setSaved(true); setTimeout(() => setSaved(false), 1500); await load(); } catch (e) { setErr(describeApiError(e)); }
  };
  const toggleOpen = async () => {
    if (!state?.open && !confirmOpen) { setConfirmOpen(true); return; }
    setConfirmOpen(false);
    try { await api.openPhase2(projectId, !state?.open); await load(); } catch (e) { setErr(describeApiError(e)); }
  };
  const generate = async (c: "prompt1" | "prompt2") => {
    setGen("…");
    try { const r: any = await api.generateProposalBatch(projectId, { prompt_condition: c }); setGen(t("adm2.generateResult", { ok: r.ok, total: r.total, failed: r.failed.length })); } catch (e) { setGen(describeApiError(e)); }
  };
  const doExport = async (table: "units" | "proposals" | "legacy" | "reannotations", format: "csv" | "jsonl" | "json") => {
    try { const r = await api.exportProvenance(projectId, { format, table, includeText: exp.includeText, identify: exp.identify }); download(r.blob, r.filename ?? `provenance-${table}.${format}`); } catch (e) { setErr(describeApiError(e)); }
  };

  const s = state?.settings;
  // Opening freezes Phase 1 for good, so it is not offered while the chosen provider cannot produce any suggestion.
  const openBlocked = !state?.open && liveConfigured === false && (s?.llm_provider ?? "live") === "live";
  const kap = (k: any) => (k?.kappa == null ? t("adm2.dash.kappaUndefined") : Number(k.kappa).toFixed(3));
  const renderToggle = (k: keyof Phase2Settings, label: string) => (
    <label key={k} className="check"><input type="checkbox" checked={Boolean(s?.[k])} onChange={(e) => void setSetting({ [k]: e.target.checked } as any)} data-testid={`set-${k}`} /> {label}</label>
  );

  // Denominator for every bar's percent label is the sum of its own group (all 5 transition counts,
  // or all 4 independence counts), never the single largest category — see BreakdownRow's comment.
  const totalTransition = dash ? TRANSITIONS.reduce((s, k) => s + Number(dash.transition_counts[k] ?? 0), 0) : 0;
  const totalIndependence = dash ? INDEPENDENCE.reduce((s, k) => s + Number(dash.h1_independence_counts[k] ?? 0), 0) : 0;

  return (
    <div className="page-wide" data-testid="phase2-admin">
      <Link to={`/projects/${projectId}`} style={{ fontSize: 13, color: "var(--color-text-muted)", textDecoration: "none" }}>← {t("adm2.back")}</Link>
      <h1 style={{ fontSize: 22, marginTop: 4 }}>{t("adm2.title")}</h1>
      {err && <div className="error-box" role="alert" data-testid="adm2-error">{err} <button className="btn sm" onClick={() => void load()}>{t("p2.retry")}</button></div>}
      {saved && <div className="notice-box" role="status">{t("adm2.saved")}</div>}

      {!state ? (!err && <div className="card skeleton" style={{ height: 200 }} data-testid="adm2-loading" />) : (<>
      <section className="card">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div>
            <h3 style={{ marginBottom: 4 }}>{t("adm2.status")}</h3>
            <p data-testid="p2-status" style={{ margin: 0 }}>
              <span className={`badge ${state?.open ? "green" : "yellow"}`}>{state?.open ? t("adm2.statusOpen") : t("adm2.statusClosed")}</span>
              {state?.opened_at && <span className="muted"> · {t("adm2.openedAt", { when: new Date(state.opened_at).toLocaleString() })}</span>}
            </p>
          </div>
          <button className="btn primary" onClick={toggleOpen} disabled={confirmOpen || openBlocked} data-testid="toggle-open">{state?.open ? t("adm2.close") : t("adm2.open")}</button>
        </div>
        {openBlocked && <p className="notice-box" role="status" data-testid="open-blocked">{t("adm2.openBlockedLive")}</p>}
        {confirmOpen && (
          <div className="notice-box" role="alertdialog" aria-label={t("adm2.openConfirmTitle")} data-testid="open-confirm">
            <p style={{ margin: "0 0 8px" }}><strong>{t("adm2.openConfirmTitle")}</strong> {t("adm2.openConfirmBody")}</p>
            <div className="btn-group">
              <button className="btn primary" onClick={() => void toggleOpen()} data-testid="confirm-open">{t("adm2.openConfirmYes")}</button>
              <button className="btn" onClick={() => setConfirmOpen(false)}>{t("common.cancel")}</button>
            </div>
          </div>
        )}
        <p className="muted" style={{ marginTop: 10 }}>{t("adm2.openHint")}</p>
        <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 12 }}>
          <label style={{ display: "block" }}>{t("adm2.provider")}<br />
            <select value={s?.llm_provider ?? "live"} onChange={(e) => void setSetting({ llm_provider: e.target.value as "mock" | "live" })} data-testid="set-provider" style={{ marginTop: 4 }}>
              <option value="mock">{t("adm2.provider.mock")}</option>
              <option value="live">{t("adm2.provider.live")}{liveConfigured === false ? ` — ${t("adm2.provider.liveMissing")}` : ""}</option>
            </select>
          </label>
          <label style={{ display: "block" }}>{t("adm2.contextScope")}<br />
            <select value={s?.llm_context_scope ?? "document"} onChange={(e) => void setSetting({ llm_context_scope: e.target.value as "document" | "unit" })} data-testid="set-context-scope" style={{ marginTop: 4 }}>
              <option value="document">{t("adm2.contextScope.document")}</option>
              <option value="unit">{t("adm2.contextScope.unit")}</option>
            </select>
          </label>
        </div>
        {liveConfigured === false && (s?.llm_provider ?? "live") === "live" && (
          <p className="notice-box" role="status" data-testid="live-missing">{t("adm2.provider.liveMissingHint")}</p>
        )}
        <p className="muted">{t("adm2.contextScopeHelp")}</p>
      </section>

      <section className="card">
        <h3>{t("adm2.settings")}</h3>
        <div className="grid-fields" style={{ marginTop: 4 }}>
          {renderToggle("show_ai_explanation", t("adm2.showExplanation"))}
          {renderToggle("show_ai_self_confidence", t("adm2.showConfidence"))}
          {renderToggle("collect_human_explanation", t("adm2.collectExplanation"))}
          {renderToggle("collect_human_confidence", t("adm2.collectConfidence"))}
          {renderToggle("require_explanation_on_override", t("adm2.requireExplanation"))}
        </div>
      </section>

      <section className="card">
        <h3>{t("adm2.generate")}</h3>
        <p className="muted">{t("adm2.generateHint")}</p>
        <div className="btn-group">
          <button className="btn" onClick={() => void generate("prompt1")} data-testid="gen-prompt1">{t("adm2.generateRun", { cond: t("p2.cond.prompt1") })}</button>
          <button className="btn" onClick={() => void generate("prompt2")}>{t("adm2.generateRun", { cond: t("p2.cond.prompt2") })}</button>
        </div>
        {gen && <p role="status" data-testid="gen-result">{gen}</p>}
      </section>
      </>)}

      {dash && (
        <section className="chart-card" data-testid="dashboard">
          <div className="chart-header">
            <span className="chart-title">{t("adm2.dashboard")}</span>
            {dash.demo_mode && <span className="chip chip-demo" data-testid="dash-demo-badge">{t("p2.demoBadge")}</span>}
          </div>

          <div className="dashboard-grid">
            <StatTile label={t("adm2.dash.participants")} value={dash.participants} />
            <StatTile label={t("adm2.dash.h1")} value={dash.h1_total} valueTestId="dash-h1" accent="#6366f1" />
            <StatTile label={t("adm2.dash.h2")} value={dash.h2_total} valueTestId="dash-h2" accent="#10b981" />
            <StatTile label={t("adm2.dash.missing")} value={dash.h2_missing} accent={dash.h2_missing > 0 ? "#f59e0b" : undefined} />
          </div>

          <h4 style={{ marginTop: 20 }}>{t("adm2.dash.interactions")}</h4>
          <div className="dashboard-grid">
            <StatTile label={t("adm2.dash.accept")} value={dash.interaction_counts.accept} valueTestId="dash-accept" />
            <StatTile label={t("adm2.dash.override")} value={dash.interaction_counts.override} valueTestId="dash-override" />
            <StatTile label={t("adm2.dash.bulk")} value={dash.interaction_counts.bulk_accept} valueTestId="dash-bulk" />
          </div>

          <h4 style={{ marginTop: 20, marginBottom: 2 }}>{t("adm2.dash.transitions")}</h4>
          <p className="muted" style={{ marginTop: 0, marginBottom: 8, fontSize: 12 }}>{t("adm2.dash.totalN", { n: totalTransition })}</p>
          <div className="card" style={{ background: "var(--color-surface-hover)" }}>
            {TRANSITIONS.map((k) => (
              <BreakdownRow key={k} label={t(`adm2.dash.t.${k}`)} value={Number(dash.transition_counts[k] ?? 0)} total={totalTransition} color={TRANSITION_COLOR[k]} />
            ))}
          </div>

          <h4 style={{ marginTop: 20, marginBottom: 2 }}>{t("adm2.dash.independence")}</h4>
          <p className="muted" style={{ marginTop: 0, marginBottom: 8, fontSize: 12 }}>{t("adm2.dash.totalN", { n: totalIndependence })}</p>
          <div className="card" style={{ background: "var(--color-surface-hover)" }}>
            {INDEPENDENCE.map((k) => (
              <BreakdownRow key={k} label={t(`adm2.dash.i.${k}`)} value={Number(dash.h1_independence_counts[k] ?? 0)} total={totalIndependence} color={INDEPENDENCE_COLOR[k]} testId={`indep-${k}`} />
            ))}
          </div>

          {/* Human–AI agreement is shown with neutral styling on purpose: a higher kappa is not the
              same thing as "better coding quality", so it must not be color-coded red/yellow/green
              the way human inter-rater reliability is elsewhere in the app. */}
          <p className="muted" style={{ marginTop: 20 }}>{t("adm2.dash.kappaNote")}</p>
          <div className="dashboard-grid">
            <div className="metric-card">
              <div className="metric-value" style={{ fontSize: 16 }}>{t("adm2.dash.kappaH1", { k: kap(dash.h1_vs_ai), n: dash.h1_vs_ai.n })}</div>
            </div>
            <div className="metric-card">
              <div className="metric-value" style={{ fontSize: 16 }}>{t("adm2.dash.kappaH2", { k: kap(dash.h2_vs_ai), n: dash.h2_vs_ai.n })}</div>
            </div>
          </div>
        </section>
      )}

      <section className="card">
        <h3>{t("adm2.export")}</h3>
        <p className="muted">{t("adm2.export.columnsDoc")}</p>
        <details data-testid="data-dictionary">
          <summary>{t("adm2.export.columnsShow")}</summary>
          <div style={{ maxHeight: 420, overflowY: "auto" }}><DataDictionary md={dataDictionary} /></div>
        </details>
        <div className="grid-fields" style={{ marginTop: 10 }}>
          <label className="check"><input type="checkbox" checked={exp.includeText} onChange={(e) => { const v = e.target.checked; setExp((x) => ({ ...x, includeText: v })); }} /> {t("adm2.export.includeText")}</label>
          <label className="check"><input type="checkbox" checked={exp.identify} onChange={(e) => { const v = e.target.checked; setExp((x) => ({ ...x, identify: v })); }} data-testid="export-identify" /> {t("adm2.export.identify")}</label>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
          {(["units", "proposals", "reannotations", "legacy"] as const).map((tb) => (
            <div key={tb} className="export-row">
              <span>{t(`adm2.export.${tb}`)}</span>
              {(["csv", "jsonl", "json"] as const).map((f) => <button key={f} className="btn sm" onClick={() => void doExport(tb, f)} data-testid={`export-${tb}-${f}`}>{t("adm2.export.download")} {f.toUpperCase()}</button>)}
            </div>
          ))}
        </div>
      </section>

      <EdAlPanel projectId={projectId} />
    </div>
  );
}

function EdAlPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [p, setP] = useState<Record<keyof EdAlParamsBody, string>>({ candidate_k: "80", top_h: "40", sample_n: "3", active_m: "20", temperature: "0.7", seed: "" });
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [runId, setRunId] = useState("");
  const [scores, setScores] = useState<any[]>([]);
  const [results, setResults] = useState<any[]>([]);
  const [published, setPublished] = useState<number | null>(null);

  const loadResults = useCallback(async () => { try { setResults(((await api.getAlResults(projectId)) as any).units ?? []); } catch { setResults([]); } }, [projectId]);
  useEffect(() => { void loadResults(); }, [loadResults]);

  const run = async () => {
    setBusy(true); setMsg(null); setPublished(null); setScores([]);
    try {
      const body: Partial<EdAlParamsBody> = {};
      for (const k of Object.keys(p) as Array<keyof EdAlParamsBody>) if (p[k].trim() !== "") body[k] = Number(p[k]);
      let r: any = await api.runEdAl(projectId, body);
      setRunId(r.run_id);
      let guard = 0;
      while (r.status === "running" && guard++ < 500) {
        setProgress({ done: r.progress?.scored ?? 0, total: r.progress?.total ?? 0 });
        r = await api.stepEdAl(projectId, r.run_id);
      }
      setProgress(null);
      const sc: any = await api.getAlScores(projectId, r.run_id);
      setScores(sc.scores);
      const st: any = await api.getAlStatus(projectId, r.run_id);
      const warn = st.warnings?.length ? ` ${t("adm2.edal.warnings", { w: st.warnings.join(", ") })}` : "";
      setMsg({ kind: "ok", text: t("adm2.edal.done", { n: st.selected }) + warn });
    } catch (e) {
      setProgress(null);
      setMsg({ kind: "err", text: t("adm2.edal.failed", { msg: describeApiError(e) }) });
    } finally { setBusy(false); }
  };
  const publish = async () => {
    try { const r: any = await api.publishAl(projectId, runId || undefined); setPublished(r.selected); await loadResults(); } catch (e) { setMsg({ kind: "err", text: describeApiError(e) }); }
  };
  const field = (k: keyof EdAlParamsBody) => (
    <label key={k} className="field">{t(`adm2.edal.param.${k}`)}
      <input inputMode="decimal" value={p[k]} onChange={(e) => { const v = e.target.value; setP((prev) => ({ ...prev, [k]: v })); }} data-testid={`edal-${k}`} />
    </label>
  );
  const selected = scores.filter((s) => s.selected).sort((a, b) => a.selection_rank - b.selection_rank);
  return (
    <section className="card" id="edal" data-testid="edal-panel">
      <h3>{t("adm2.edal")}</h3>
      <p className="muted">{t("adm2.edal.intro")}</p>
      <div className="grid-fields">{(["candidate_k", "top_h", "sample_n", "active_m", "temperature", "seed"] as const).map(field)}</div>
      <button className="btn primary" onClick={() => void run()} disabled={busy} data-testid="edal-run">{busy ? t("p2.working") : t("adm2.edal.run")}</button>
      {progress && <p role="status">{t("adm2.edal.running", progress)}</p>}
      {msg && <div className={msg.kind === "ok" ? "notice-box" : "error-box"} role={msg.kind === "ok" ? "status" : "alert"} data-testid="edal-msg">{msg.text}</div>}
      {selected.length > 0 && (
        <>
          <h4>{t("adm2.edal.scores")}</h4>
          <div className="table-scroll">
            <table className="table" data-testid="edal-table">
              <thead><tr><th>{t("adm2.edal.colRank")}</th><th>{t("adm2.edal.colEntropy")}</th><th>{t("adm2.edal.colSamples")}</th><th>{t("adm2.edal.colText")}</th></tr></thead>
              <tbody>{selected.map((s) => <tr key={s.item_id}><td>{s.selection_rank}</td><td>{Number(s.entropy).toFixed(3)}</td><td>{(s.sampled_labels ?? []).join(", ")}</td><td dir="auto">{String(s.text ?? "").slice(0, 120)}</td></tr>)}</tbody>
            </table>
          </div>
          <button className="btn" onClick={() => void publish()} data-testid="edal-publish">{t("adm2.edal.publish")}</button>
        </>
      )}
      {published != null && <p role="status" data-testid="edal-published">{t("adm2.edal.published", { n: published })}</p>}
      {results.length > 0 && (
        <>
          <h4>{t("adm2.edal.results")}</h4>
          <ul>{results.map((u) => <li key={u.item_id}>#{u.selection_rank} — {t("adm2.edal.resultLine", { n: u.n_reannotations })} {Object.entries(u.label_counts ?? {}).map(([l, n]) => `${l}:${n}`).join(" ")}</li>)}</ul>
        </>
      )}
    </section>
  );
}
