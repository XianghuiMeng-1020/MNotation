import { useEffect, useRef, useState } from "react";
import { api, describeApiError, type DocumentContextData } from "../lib/api";
import { useI18n } from "../lib/i18n";

const cache = new Map<string, Promise<DocumentContextData | null>>();
function load(projectId: string, itemId: string) {
  const key = `${projectId}|${itemId}`;
  if (!cache.has(key)) {
    const p = api.getDocumentContext(projectId, itemId).then((r) => r.document);
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return cache.get(key)!;
}

/**
 * The parent document of a unit, paragraphs in order, with the unit being coded highlighted and scrolled into view.
 * Shows document text only (never labels or AI output), so it is safe in Phase 1.
 */
export function DocumentContext({ projectId, itemId, collapsible = false }: { projectId: string; itemId: string; collapsible?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(!collapsible);
  const [doc, setDoc] = useState<DocumentContextData | null>(null);
  const [error, setError] = useState("");
  const targetRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError("");
    load(projectId, itemId).then((d) => { if (alive) setDoc(d); }).catch((e) => { if (alive) setError(describeApiError(e)); });
    return () => { alive = false; };
  }, [projectId, itemId, open]);

  useEffect(() => {
    const el = targetRef.current;
    const box = el?.closest(".doc-context-body") as HTMLElement | null;
    if (el && box) box.scrollTop = Math.max(0, el.offsetTop - box.offsetTop - box.clientHeight / 3);
  }, [doc, open]);

  const paragraphs: DocumentContextData["units"][] = [];
  for (const u of doc?.units ?? []) {
    const last = paragraphs[paragraphs.length - 1];
    if (last && last[0].paragraph_index === u.paragraph_index) last.push(u); else paragraphs.push([u]);
  }
  const position = doc ? t("doc.position", { i: doc.target_index, n: doc.units.length }) : "";

  return (
    <section className="doc-context" data-testid="doc-context" aria-label={t("doc.title")}>
      <div className="doc-context-head">
        <strong>{t("doc.title")}</strong>
        {doc && <span className="muted" data-testid="doc-position">{doc.doc_title ? `${doc.doc_title} · ` : ""}{position}</span>}
        {collapsible && (
          <button type="button" className="btn sm" aria-expanded={open} onClick={() => setOpen((o) => !o)} data-testid="doc-toggle">
            {open ? t("doc.hide") : t("doc.show")}
          </button>
        )}
      </div>
      {open && (
        error ? <div className="error-box" role="alert">{error}</div>
        : !doc ? <span className="spinner sm" aria-label={t("common.loading")} />
        : (
          <div className="doc-context-body" tabIndex={0} dir="auto">
            {paragraphs.map((para) => (
              <p key={`${para[0].paragraph_index}-${para[0].unit_index}`}>
                {para.map((u) => u.item_id === itemId
                  ? <mark key={u.item_id} ref={targetRef as any} className="doc-target" data-testid="doc-target" aria-current="true">{u.text}</mark>
                  : <span key={u.item_id}>{u.text}</span>
                ).reduce<React.ReactNode[]>((acc, el, i) => (i ? [...acc, " ", el] : [el]), [])}
              </p>
            ))}
          </div>
        )
      )}
      {open && doc && <div className="muted doc-context-note">{t("doc.note")}</div>}
    </section>
  );
}
