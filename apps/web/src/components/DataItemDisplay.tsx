import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";

type Item = { item_id: string; content_text: string; context_json?: any; doc_id?: string | null; source_id?: string | null };

function speakerOf(ctx: unknown): string {
  let o: any = ctx;
  if (typeof o === "string") { try { o = JSON.parse(o); } catch { return ""; } }
  if (!o || typeof o !== "object" || Array.isArray(o)) return "";
  const k = Object.keys(o).find((x) => /^(speaker|role)$/i.test(x.trim()));
  return k && typeof o[k] === "string" ? o[k] : "";
}

export function DataItemDisplay({
  item,
  projectId,
  labels = []
}: {
  item: Item | null;
  projectId?: string;
  labels?: string[];
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [spanNote, setSpanNote] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setSpanNote("");
  }, [item?.item_id]);

  if (!item) return <div className="card">No item.</div>;

  const onMouseUp = async () => {
    if (!projectId || labels.length === 0) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = item.content_text ?? "";
    const start = text.indexOf(sel.toString());
    if (start < 0 || !sel.toString().trim()) return;
    const end = start + sel.toString().length;
    const label = window.prompt(`Label span [${start}-${end}] as:`, labels[0]);
    if (!label || !labels.includes(label)) return;
    setSaving(true);
    try {
      await api.postSpanAnnotation(projectId, { item_id: item.item_id, start_offset: start, end_offset: end, label });
      setSpanNote(`Saved span → ${label}`);
    } catch (e: any) {
      setSpanNote(e?.message ?? "Span save failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="card">
      <h3>{item.source_id ? `Unit ${item.source_id}` : "Unit"}</h3>
      {speakerOf(item.context_json) && <p className="muted" data-testid="unit-speaker" style={{ margin: "0 0 4px" }}>Speaker: <strong>{speakerOf(item.context_json)}</strong></p>}
      <p ref={ref} onMouseUp={onMouseUp} style={{ userSelect: "text", lineHeight: 1.65 }}>
        {item.content_text}
      </p>
      {projectId && labels.length > 0 && (
        <p style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
          Optional: select part of the text to mark a span with a code. {saving ? "Saving…" : spanNote}
        </p>
      )}
    </div>
  );
}
