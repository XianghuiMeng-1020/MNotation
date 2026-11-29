/**
 * Full-document context for units imported with a document (essay) chunk mode.
 *
 * A unit's document is the set of units sharing (project_id, dataset_id, parent_doc_id), ordered by chunk_index.
 * Only unit TEXT is returned: no labels, proposals or other participants' data, so showing it in Phase 1 does not
 * affect pre-exposure independence.
 */
import type { Env } from "./types";
import { parseJsonSafe } from "./utils";

export const MAX_DOC_UNITS = 2000;
/** Upper bound on the document text sent to an external model (characters, target unit always included). */
export const LLM_CONTEXT_MAX_CHARS = 8000;

export type DocUnit = { item_id: string; unit_index: number; paragraph_index: number; text: string };
export type DocumentContext = {
  doc_id: string;
  doc_title: string | null;
  dataset_id: string;
  target_item_id: string;
  target_index: number;
  units: DocUnit[];
};

export async function getDocumentContext(env: Env, projectId: string, itemId: string): Promise<DocumentContext | null> {
  const item = await env.DB.prepare("SELECT dataset_id, parent_doc_id, chunk_index, context_json FROM data_items WHERE project_id=? AND item_id=?")
    .bind(projectId, itemId).first<any>();
  if (!item?.parent_doc_id) return null;
  const rs = await env.DB.prepare(
    "SELECT item_id, chunk_index, content_text, context_json FROM data_items WHERE project_id=? AND dataset_id=? AND parent_doc_id=? ORDER BY chunk_index, ordering LIMIT ?"
  ).bind(projectId, item.dataset_id, item.parent_doc_id, MAX_DOC_UNITS).all<any>();
  const meta = parseJsonSafe<any>(item.context_json, {});
  return {
    doc_id: item.parent_doc_id,
    doc_title: typeof meta.doc_title === "string" && meta.doc_title ? meta.doc_title : null,
    dataset_id: item.dataset_id,
    target_item_id: itemId,
    target_index: Number(item.chunk_index),
    units: (rs.results ?? []).map((r: any) => ({
      item_id: r.item_id,
      unit_index: Number(r.chunk_index),
      paragraph_index: Number(parseJsonSafe<any>(r.context_json, {}).paragraph_index ?? 1),
      text: r.content_text
    }))
  };
}

/**
 * The exact document text given to the model when the project's context scope is "document": the document's
 * paragraphs in order, the unit to code wrapped in [[TARGET]] … [[/TARGET]]. When the document exceeds
 * LLM_CONTEXT_MAX_CHARS, whole units nearest to the target are kept (alternating before/after) and the cut is marked.
 */
export function llmDocumentText(ctx: DocumentContext, maxChars = LLM_CONTEXT_MAX_CHARS): string {
  const units = ctx.units;
  const t = units.findIndex((u) => u.item_id === ctx.target_item_id);
  if (t < 0) return "";
  const render = (u: DocUnit) => (u.item_id === ctx.target_item_id ? `[[TARGET]]${u.text}[[/TARGET]]` : u.text);
  let lo = t;
  let hi = t;
  let size = render(units[t]).length;
  for (let step = 0; ; step++) {
    const nextIdx = step % 2 === 0 ? hi + 1 : lo - 1;
    const alt = step % 2 === 0 ? lo - 1 : hi + 1;
    const pick = nextIdx >= 0 && nextIdx < units.length ? nextIdx : alt >= 0 && alt < units.length ? alt : -1;
    if (pick < 0) break;
    const add = units[pick].text.length + 1;
    if (size + add > maxChars) break;
    size += add;
    if (pick > hi) hi = pick; else lo = pick;
  }
  const parts: string[] = [];
  if (lo > 0) parts.push("[…]");
  let para = units[lo].paragraph_index;
  let line: string[] = [];
  for (let i = lo; i <= hi; i++) {
    if (units[i].paragraph_index !== para) { parts.push(line.join(" ")); line = []; para = units[i].paragraph_index; }
    line.push(render(units[i]));
  }
  parts.push(line.join(" "));
  if (hi < units.length - 1) parts.push("[…]");
  return parts.join("\n\n");
}
