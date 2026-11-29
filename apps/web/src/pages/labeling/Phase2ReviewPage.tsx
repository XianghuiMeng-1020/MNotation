import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ProgressRing } from "../../components/ProgressRing";
import { api, describeApiError, type LlmMode, type Phase2State, type Phase2Unit } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { toUiError, type UiError } from "../../lib/phase2Errors";
import { useViewTimer } from "../../hooks/useViewTimer";
import { DocumentContext } from "../../components/DocumentContext";

type RowUi = { busy?: "proposal" | "decide"; error?: UiError; changing?: boolean; finalLabel?: string; explanation?: string; confidence?: string };
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

export function Phase2ReviewPage() {
  const { projectId = "" } = useParams();
  const { t } = useI18n();
  const [state, setState] = useState<Phase2State | null>(null);
  const [units, setUnits] = useState<Phase2Unit[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const [condition, setCondition] = useState<LlmMode>("prompt1");
  const [customPrompt, setCustomPrompt] = useState("");
  const [loading, setLoading] = useState(true);
  const [fatal, setFatal] = useState<string>("");
  const [notice, setNotice] = useState("");
  const [ui, setUi] = useState<Record<string, RowUi>>({});
  // `items` is frozen when the dialog opens: exactly the units and proposal ids listed in the dialog are sent
  const [bulk, setBulk] = useState<{ confirm: boolean; busy: boolean; error?: UiError; items: Array<{ item_id: string; proposal_id: string; label: string; text: string }>; leftOut: number }>({ confirm: false, busy: false, items: [], leftOut: 0 });
  const [fetchAll, setFetchAll] = useState<{ running: boolean; done: number; total: number }>({ running: false, done: 0, total: 0 });
  const stopAll = useRef(false);
  const bulkDialog = useRef<HTMLDivElement>(null);
  useEffect(() => { if (bulk.confirm) bulkDialog.current?.scrollIntoView({ block: "nearest" }); }, [bulk.confirm]);
  // one request id per pending action: a retry after a dropped connection re-uses it, so the server can never record it twice
  const crids = useRef<Record<string, string>>({});
  const timer = useViewTimer();

  const patch = (id: string, p: Partial<RowUi>) => setUi((u) => ({ ...u, [id]: { ...u[id], ...p } }));

  const load = useCallback(async (showSpinner = true) => {
    if (!projectId) return;
    if (showSpinner) setLoading(true);
    try {
      const [st, sc] = await Promise.all([api.getPhase2State(projectId), api.getCodingScheme(projectId).catch(() => ({ labels: [] }))]);
      setState(st);
      setLabels(((sc as any)?.labels ?? []).map((x: any) => String(x.code)));
      if (st.open) {
        const r = await api.getPhase2Units(projectId, condition);
        setUnits(r.units);
      } else setUnits([]);
      setFatal("");
    } catch (e) {
      setFatal(describeApiError(e));
    } finally {
      setLoading(false);
    }
  }, [projectId, condition]);

  useEffect(() => { void load(); }, [load]);

  const reloadAfter = async (e: UiError) => {
    if (e.reload) { await load(false); setNotice(t("p2.reloaded")); }
  };

  const customOk = condition !== "custom" || customPrompt.trim().length > 0;

  const fetchProposal = async (u: Phase2Unit, regenerate = false) => {
    if (condition === "custom" && !customOk) { patch(u.item_id, { error: { key: "p2.customPlaceholder", code: "missing_custom", network: false, reload: false } }); return false; }
    patch(u.item_id, { busy: "proposal", error: undefined });
    try {
      const r = await api.requestProposal(projectId, { item_id: u.item_id, prompt_condition: condition, custom_prompt_text: condition === "custom" ? customPrompt : undefined, regenerate });
      setUnits((all) => all.map((x) => (x.item_id === u.item_id ? { ...x, proposal: r.proposal } : x)));
      patch(u.item_id, { busy: undefined });
      return true;
    } catch (e) {
      patch(u.item_id, { busy: undefined, error: toUiError(e) });
      return false;
    }
  };

  const fetchingAll = useRef(false);
  const fetchEveryPending = async () => {
    if (fetchingAll.current) return;
    fetchingAll.current = true;
    const todo = units.filter((u) => !u.decision && !u.proposal);
    stopAll.current = false;
    setFetchAll({ running: true, done: 0, total: todo.length });
    let done = 0;
    for (const u of todo) {
      if (stopAll.current) break;
      await fetchProposal(u);
      done++;
      setFetchAll({ running: true, done, total: todo.length });
    }
    setFetchAll({ running: false, done, total: todo.length });
    fetchingAll.current = false;
  };

  const decide = async (u: Phase2Unit, action: "accept" | "override") => {
    if (!u.proposal) return;
    const row = ui[u.item_id] ?? {};
    const key = `${u.item_id}:${u.proposal.proposal_id}:${action}:${action === "override" ? row.finalLabel : ""}`;
    crids.current[key] ??= uuid();
    patch(u.item_id, { busy: "decide", error: undefined });
    try {
      const conf = row.confidence ? Number(row.confidence) : undefined;
      const r: any = await api.decidePhase2(projectId, {
        item_id: u.item_id, proposal_id: u.proposal.proposal_id, action,
        final_label: action === "override" ? row.finalLabel : undefined,
        explanation: row.explanation?.trim() ? row.explanation.trim() : undefined,
        confidence: conf, active_ms: timer.read(u.item_id), client_request_id: crids.current[key]
      });
      delete crids.current[key];
      setUnits((all) => all.map((x) => (x.item_id === u.item_id ? { ...x, decision: { decision_id: r.decision.decision_id, final_label: r.decision.final_label, interaction_type: r.decision.interaction_type, proposal_id: r.decision.proposal_id, prompt_condition: r.decision.prompt_condition } } : x)));
      patch(u.item_id, { busy: undefined, changing: false });
      setState((s) => (s ? { ...s, my: { ...s.my, h2_done: s.my.h2_done + (r.idempotent ? 0 : 1), h2_pending: Math.max(0, s.my.h2_pending - (r.idempotent ? 0 : 1)) } } : s));
    } catch (e) {
      const ui2 = toUiError(e);
      if (!ui2.network) delete crids.current[key]; // definitive answer: next attempt is a new request
      patch(u.item_id, { busy: undefined, error: ui2 });
      await reloadAfter(ui2);
    }
  };

  const pendingWithProposal = useMemo(() => units.filter((u) => !u.decision && u.proposal), [units]);
  const pendingWithout = useMemo(() => units.filter((u) => !u.decision && !u.proposal), [units]);
  const failedCount = pendingWithout.filter((u) => ui[u.item_id]?.error).length;
  // while any suggestion is still being generated the set of acceptable units is not final: no bulk acceptance
  const proposalsLoading = fetchAll.running || Object.values(ui).some((r) => r.busy === "proposal");

  const openBulk = () => {
    if (proposalsLoading || pendingWithProposal.length === 0) return;
    setBulk({
      confirm: true, busy: false, leftOut: pendingWithout.length,
      items: pendingWithProposal.map((u) => ({ item_id: u.item_id, proposal_id: u.proposal!.proposal_id, label: u.proposal!.proposed_label, text: u.text }))
    });
  };

  const acceptAll = async () => {
    const items = bulk.items.map(({ item_id, proposal_id }) => ({ item_id, proposal_id }));
    if (!items.length) return;
    const bulkKey = `${condition}|${items.map((i) => `${i.item_id}=${i.proposal_id}`).join(",")}`;
    crids.current[bulkKey] ??= uuid();
    setBulk((b) => ({ ...b, busy: true, error: undefined }));
    try {
      const r: any = await api.acceptAllPhase2(projectId, { prompt_condition: condition, items, expected_count: items.length, client_request_id: crids.current[bulkKey] });
      delete crids.current[bulkKey];
      const leftOut = bulk.leftOut;
      setBulk({ confirm: false, busy: false, items: [], leftOut: 0 });
      setNotice(leftOut > 0 ? `${t("p2.acceptAllDone", { n: r.accepted })} ${t("p2.acceptAllRemaining", { n: leftOut })}` : t("p2.acceptAllDone", { n: r.accepted }));
      await load(false);
    } catch (e) {
      const ui2 = toUiError(e);
      if (!ui2.network) delete crids.current[bulkKey];
      setBulk((b) => ({ ...b, confirm: !ui2.reload, busy: false, error: ui2 }));
      await reloadAfter(ui2);
    }
  };

  const openPhase2 = async () => {
    try { await api.openPhase2(projectId, true); await load(false); } catch (e) { setFatal(describeApiError(e)); }
  };

  const isManager = state?.role === "owner" || state?.role === "admin";
  const done = state?.my.h2_done ?? 0;
  const total = state?.my.h1_done ?? 0;
  const msg = (e: UiError) => t(e.key, e.params);

  return (
    <div className="page" data-testid="phase2-page">
      <div className="progress-header">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <ProgressRing done={done} total={total} />
          <div className="progress-info">
            <div className="progress-title">
              {t("p2.title")} {state?.demo_mode && <span className="chip chip-demo" data-testid="demo-badge">{t("p2.demoBadge")}</span>}
            </div>
            <div className="progress-subtitle" data-testid="p2-progress">{t("p2.progress", { done, total })}</div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          {isManager && <Link to={`/projects/${projectId}/review/admin`} className="btn sm" data-testid="p2-manage-link">{t("p2.manage")}</Link>}
          <Link to={`/projects/${projectId}`} aria-label={t("projects.backToProject")} style={{ fontSize: 12, color: "var(--color-text-muted)", textDecoration: "none" }}>←</Link>
        </div>
      </div>

      {state?.demo_mode && <div className="notice-box" role="note">{t("p2.demoNote")}</div>}
      {fatal && (
        <div className="error-box" role="alert" data-testid="p2-fatal">
          {fatal} <button className="btn sm" onClick={() => void load()}>{t("p2.retry")}</button>
        </div>
      )}
      {notice && <div className="notice-box" role="status" data-testid="p2-notice">{notice}</div>}

      {loading ? (
        <div className="card" style={{ textAlign: "center", padding: 48 }}><span className="spinner" aria-label={t("common.loading")} /></div>
      ) : state && !state.open ? (
        <div className="card" data-testid="p2-closed">
          <h3 style={{ marginTop: 0 }}>{t("p2.closedTitle")}</h3>
          <p>{t("p2.closedBody")}</p>
          <div className="btn-group">
            <Link className="btn primary" to={`/projects/${projectId}/label`}>{t("p2.goPhase1")}</Link>
            {isManager && <button className="btn" onClick={openPhase2} data-testid="p2-open-now">{t("p2.openNow")}</button>}
          </div>
        </div>
      ) : state ? (
        <>
          <div className="segmented" role="tablist" aria-label={t("p2.condition")}>
            {(["prompt1", "prompt2", "custom"] as LlmMode[]).map((c) => (
              <button key={c} role="tab" aria-selected={condition === c} className={`segmented-btn${condition === c ? " active" : ""}`} onClick={() => { setCondition(c); setNotice(""); }} data-testid={`cond-${c}`}>
                {t(`p2.cond.${c}`)}
              </button>
            ))}
          </div>
          {condition === "custom" && (
            <div className="form-group" style={{ marginTop: 0 }}>
              <textarea rows={3} value={customPrompt} maxLength={2000} onChange={(e) => setCustomPrompt(e.target.value)} placeholder={t("p2.customPlaceholder")} aria-label={t("p2.customPlaceholder")} data-testid="custom-prompt" />
            </div>
          )}

          {units.length === 0 ? (
            <div className="card" style={{ textAlign: "center", color: "var(--color-text-muted)" }} data-testid="p2-empty">{t("p2.noUnits")}</div>
          ) : (
            <>
              <div className="toolbar">
                {units.some((u) => !u.decision && !u.proposal) && !fetchAll.running && (
                  <button className="btn" onClick={fetchEveryPending} disabled={!customOk} data-testid="get-all">{t("p2.getAll")}</button>
                )}
                {fetchAll.running && (
                  <>
                    <span role="status">{t("p2.gettingAll", { done: fetchAll.done, total: fetchAll.total })}</span>
                    <button className="btn sm" onClick={() => { stopAll.current = true; }}>{t("p2.stopGetting")}</button>
                  </>
                )}
                <button className="btn primary" disabled={pendingWithProposal.length === 0 || bulk.busy || proposalsLoading} onClick={openBulk} data-testid="accept-all">
                  {proposalsLoading ? t("p2.acceptAllWaiting") : t("p2.acceptAll", { n: pendingWithProposal.length })}
                </button>
              </div>
              <div className="muted" role="status" data-testid="p2-readiness" data-ready={pendingWithProposal.length} data-missing={pendingWithout.length} data-failed={failedCount}>
                {t("p2.readiness", { ready: pendingWithProposal.length, pending: pendingWithProposal.length + pendingWithout.length })}
                {failedCount > 0 && <> · <span className="text-danger">{t("p2.readinessFailed", { n: failedCount })}</span></>}
              </div>

              {bulk.confirm && (
                <div ref={bulkDialog} className="card dialog" role="dialog" aria-modal="true" aria-labelledby="aa-title" data-testid="accept-all-dialog">
                  <h3 id="aa-title" style={{ marginTop: 0 }}>{t("p2.acceptAllTitle")}</h3>
                  <p>{t("p2.acceptAllBody", { n: bulk.items.length, cond: t(`p2.cond.${condition}`) })}</p>
                  {bulk.leftOut > 0 && <div className="notice-box" role="note" data-testid="accept-all-partial">{t("p2.acceptAllPartial", { n: bulk.leftOut })}</div>}
                  <ol className="bulk-list" data-testid="accept-all-items">
                    {bulk.items.map((i) => (
                      <li key={i.item_id} data-testid="accept-all-item" data-item-id={i.item_id} data-proposal-id={i.proposal_id}>
                        <span className="chip chip-ai">{i.label}</span> <span dir="auto">{i.text.length > 120 ? `${i.text.slice(0, 120)}…` : i.text}</span>
                      </li>
                    ))}
                  </ol>
                  {bulk.error && <div className="error-box" role="alert" data-testid="accept-all-error">{msg(bulk.error)}</div>}
                  <div className="btn-group">
                    <button className="btn primary" onClick={acceptAll} disabled={bulk.busy || bulk.items.length === 0} data-testid="accept-all-confirm">
                      {bulk.busy ? t("p2.working") : t("p2.acceptAllConfirm", { n: bulk.items.length })}
                    </button>
                    <button className="btn" onClick={() => setBulk({ confirm: false, busy: false, items: [], leftOut: 0 })} disabled={bulk.busy} data-testid="accept-all-cancel">{t("p2.cancel")}</button>
                    {bulk.error?.network && <button className="btn" onClick={acceptAll}>{t("p2.retry")}</button>}
                  </div>
                </div>
              )}

              <ul className="unit-list" aria-label={t("p2.title")}>
                {units.map((u) => {
                  const row = ui[u.item_id] ?? {};
                  const p = u.proposal;
                  const d = u.decision;
                  const alt = labels.filter((l) => l !== p?.proposed_label);
                  const needExplanation = state.settings.require_explanation_on_override;
                  const canSubmitChange = !!row.finalLabel && (!needExplanation || !!row.explanation?.trim());
                  const unitState = d ? "decided" : row.busy === "proposal" ? "loading" : p ? "ready" : row.error ? "failed" : "pending";
                  return (
                    <li key={u.item_id} className={`card unit-card${d ? " decided" : ""}`} ref={timer.register(u.item_id)} data-testid="unit-card" data-item-id={u.item_id} data-state={unitState}>
                      <div className="unit-text" dir="auto">{u.text}</div>
                      {u.doc_id && <DocumentContext projectId={projectId} itemId={u.item_id} collapsible />}
                      <div className="unit-meta">{t("p2.yourLabel")}: <span className="chip">{u.h1_label}</span></div>

                      {d ? (
                        <div className="decision" data-testid="decision" data-interaction={d.interaction_type}>
                          <div>{t(`p2.decided.${d.interaction_type}`)}</div>
                          <div><strong>{t("p2.decidedLabel", { label: d.final_label })}</strong> <span className="muted">· {t("p2.final")}</span></div>
                        </div>
                      ) : !p ? (
                        <div>
                          <button className="btn" onClick={() => void fetchProposal(u)} disabled={row.busy === "proposal" || !customOk} data-testid="get-suggestion">
                            {row.busy === "proposal" ? <span className="spinner sm" /> : t("p2.getSuggestion")}
                          </button>
                        </div>
                      ) : (
                        <div className="proposal" data-testid="proposal" data-proposal-id={p.proposal_id}>
                          <div>{t("p2.aiSuggests")}: <span className="chip chip-ai" data-testid="ai-label">{p.proposed_label}</span> {p.is_demo && <span className="chip chip-demo">{t("p2.demoBadge")}</span>}</div>
                          {p.explanation && <div className="muted" data-testid="ai-explanation"><em>{t("p2.aiExplanation")}:</em> {p.explanation}</div>}
                          {p.self_reported_confidence != null && <div className="muted">{t("p2.aiConfidence", { pct: Math.round(p.self_reported_confidence * 100) })}</div>}
                          {row.changing ? (
                            <div className="form-group">
                              <label>{t("p2.finalLabel")}
                                <select value={row.finalLabel ?? ""} onChange={(e) => patch(u.item_id, { finalLabel: e.target.value })} data-testid="override-select">
                                  <option value="">{t("p2.pickLabel")}</option>
                                  {alt.map((l) => <option key={l} value={l}>{l}</option>)}
                                </select>
                              </label>
                              {(state.settings.collect_human_explanation || needExplanation) && (
                                <label>{needExplanation ? t("p2.explanationRequired") : t("p2.explanationOptional")}
                                  <textarea rows={2} maxLength={2000} value={row.explanation ?? ""} onChange={(e) => patch(u.item_id, { explanation: e.target.value })} data-testid="override-explanation" />
                                </label>
                              )}
                              {state.settings.collect_human_confidence && (
                                <label>{t("p2.confidence")}
                                  <select value={row.confidence ?? ""} onChange={(e) => patch(u.item_id, { confidence: e.target.value })}>
                                    <option value="">{t("p2.confidenceNone")}</option>
                                    {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
                                  </select>
                                </label>
                              )}
                              <div className="btn-group">
                                <button className="btn primary" disabled={!canSubmitChange || row.busy === "decide"} onClick={() => void decide(u, "override")} data-testid="override-submit">{t("p2.submitChange")}</button>
                                <button className="btn" onClick={() => patch(u.item_id, { changing: false, error: undefined })}>{t("p2.cancel")}</button>
                              </div>
                            </div>
                          ) : (
                            <>
                              {state.settings.collect_human_confidence && (
                                <label className="inline">{t("p2.confidence")}
                                  <select value={row.confidence ?? ""} onChange={(e) => patch(u.item_id, { confidence: e.target.value })}>
                                    <option value="">{t("p2.confidenceNone")}</option>
                                    {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
                                  </select>
                                </label>
                              )}
                              <div className="btn-group">
                                <button className="btn success" disabled={row.busy === "decide"} onClick={() => void decide(u, "accept")} data-testid="accept">{row.busy === "decide" ? t("p2.working") : `${t("p2.accept")} ✓`}</button>
                                <button className="btn" onClick={() => patch(u.item_id, { changing: true, error: undefined })} data-testid="change">{t("p2.change")}</button>
                                <button className="btn sm" title={t("p2.regenerateWarn")} onClick={() => void fetchProposal(u, true)} disabled={row.busy === "proposal"} data-testid="regenerate">{t("p2.regenerate")}</button>
                              </div>
                            </>
                          )}
                        </div>
                      )}
                      {row.error && (
                        <div className="error-box" role="alert" data-testid="unit-error">
                          {msg(row.error)} {(row.error.network || row.error.code.startsWith("llm_") || row.error.code === "invalid_model_output") && !d && (
                            <button className="btn sm" onClick={() => (p ? void decide(u, row.changing ? "override" : "accept") : void fetchProposal(u))}>{t("p2.retry")}</button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      ) : null}
    </div>
  );
}
