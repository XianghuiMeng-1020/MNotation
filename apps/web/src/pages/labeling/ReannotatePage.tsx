import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, ApiError, describeApiError, type ReannotationUnit } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { toUiError } from "../../lib/phase2Errors";
import { DocumentContext } from "../../components/DocumentContext";
import { useViewTimer } from "../../hooks/useViewTimer";

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

export function ReannotatePage() {
  const { projectId = "" } = useParams();
  const { t } = useI18n();
  const [units, setUnits] = useState<ReannotationUnit[]>([]);
  const [runId, setRunId] = useState("");
  const [labels, setLabels] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [closed, setClosed] = useState(false);
  const [fatal, setFatal] = useState("");
  const [row, setRow] = useState<Record<string, { label?: string; note?: string; busy?: boolean; err?: string }>>({});
  const crids = useRef<Record<string, string>>({});
  const timer = useViewTimer();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [r, sc] = await Promise.all([api.getReannotationUnits(projectId), api.getCodingScheme(projectId)]);
      setUnits(r.units); setRunId(r.run_id); setClosed(false);
      setLabels(((sc as any)?.labels ?? []).map((x: any) => String(x.code)));
    } catch (e) {
      if (e instanceof ApiError && e.code === "reannotation_not_open") setClosed(true); else setFatal(describeApiError(e));
    } finally { setLoading(false); }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  const submit = async (u: ReannotationUnit) => {
    const r = row[u.item_id] ?? {};
    if (!r.label) return;
    const key = `${u.item_id}:${r.label}`;
    crids.current[key] ??= uuid();
    setRow((s) => ({ ...s, [u.item_id]: { ...r, busy: true, err: undefined } }));
    try {
      await api.submitReannotation(projectId, { item_id: u.item_id, label: r.label, run_id: runId, note: r.note?.trim() || undefined, active_ms: timer.read(u.item_id), client_request_id: crids.current[key] });
      delete crids.current[key];
      setUnits((all) => all.map((x) => (x.item_id === u.item_id ? { ...x, my_label: r.label! } : x)));
      setRow((s) => ({ ...s, [u.item_id]: { ...r, busy: false } }));
    } catch (e) {
      const ui = toUiError(e, "re");
      if (!ui.network) delete crids.current[key];
      setRow((s) => ({ ...s, [u.item_id]: { ...r, busy: false, err: t(ui.key, ui.params) } }));
      if (ui.reload) void load();
    }
  };

  const pending = units.filter((u) => !u.my_label && u.available).length;
  return (
    <div className="page" data-testid="reannotate-page">
      <div className="progress-header">
        <div className="progress-info">
          <div className="progress-title">{t("re.title")}</div>
          <div className="progress-subtitle">{t("re.pending", { n: pending })}</div>
        </div>
        <Link to={`/projects/${projectId}`} aria-label={t("projects.backToProject")} style={{ fontSize: 12, color: "var(--color-text-muted)", textDecoration: "none" }}>←</Link>
      </div>
      {fatal && <div className="error-box" role="alert">{fatal} <button className="btn sm" onClick={() => void load()}>{t("p2.retry")}</button></div>}
      {loading ? <div className="card" style={{ textAlign: "center", padding: 48 }}><span className="spinner" /></div>
        : closed ? <div className="card" data-testid="re-closed">{t("re.closed")}</div>
        : (
          <>
            <p>{t("re.intro")}</p>
            {pending === 0 && units.length > 0 && <div className="notice-box" role="status">{t("re.allDone")}</div>}
            <ul className="unit-list">
              {units.map((u) => {
                const r = row[u.item_id] ?? {};
                return (
                  <li key={u.item_id} className="card unit-card" ref={timer.register(u.item_id)} data-testid="re-card">
                    <div className="unit-text" dir="auto">{u.text}</div>
                    {u.doc_id && <DocumentContext projectId={projectId} itemId={u.item_id} collapsible />}
                    <div className="unit-meta"><span className="chip">{t(`re.kind.${u.kind}`)}</span></div>
                    {u.my_label ? <div className="decision" data-testid="re-saved">{t("re.saved", { label: u.my_label })}</div>
                      : !u.available ? <div className="muted">{t("re.blocked")}</div>
                      : (
                        <div className="form-group">
                          <div className="label-grid" role="radiogroup">
                            {labels.map((l) => (
                              <button key={l} type="button" role="radio" aria-checked={r.label === l} className={`btn${r.label === l ? " primary" : ""}`} onClick={() => setRow((s) => ({ ...s, [u.item_id]: { ...r, label: l } }))} data-testid={`re-label-${l}`}>{l}</button>
                            ))}
                          </div>
                          <label>{t("re.note")}<textarea rows={2} maxLength={1000} value={r.note ?? ""} onChange={(e) => setRow((s) => ({ ...s, [u.item_id]: { ...r, note: e.target.value } }))} /></label>
                          <button className="btn primary" disabled={!r.label || r.busy} onClick={() => void submit(u)} data-testid="re-submit">{r.busy ? t("p2.working") : t("re.submit")}</button>
                          {r.err && <div className="error-box" role="alert">{r.err}</div>}
                        </div>
                      )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
    </div>
  );
}
