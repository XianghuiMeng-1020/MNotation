import { ApiError } from "./api";

/** Error codes the Phase 2 / re-annotation UI has a translated message for (`p2.err.<code>` / `re.err.<code>`). */
const P2 = new Set(["h1_required", "phase2_closed", "already_decided", "idempotency_conflict", "batch_rejected", "count_mismatch", "invalid_model_output", "llm_rate_limited", "llm_timeout", "llm_auth_error", "llm_upstream_error", "no_llm_provider", "explanation_required", "invalid_label", "custom_limit_exceeded"]);
const RE = new Set(["already_reannotated", "finish_review_first", "stale_run"]);

/** Codes after which the on-screen list is stale and must be reloaded from the server. */
export const RELOAD_CODES = new Set(["already_decided", "idempotency_conflict", "batch_rejected", "count_mismatch", "proposal_not_found", "proposal_invalid", "conflict_retry", "stale_run"]);

export type UiError = { key: string; params?: Record<string, string | number>; code: string; network: boolean; reload: boolean };

/** Translate any thrown value into a translation key (never raw JSON). `network` = no response was received: the same request can be retried safely. */
export function toUiError(e: unknown, scope: "p2" | "re" = "p2"): UiError {
  if (e instanceof ApiError) {
    const known = (scope === "re" ? RE : P2).has(e.code) || (scope === "re" && P2.has(e.code));
    if (known) return { key: `${RE.has(e.code) ? "re" : "p2"}.err.${e.code}`, code: e.code, network: false, reload: RELOAD_CODES.has(e.code) };
    return { key: "p2.err.generic", params: { msg: String(e.body?.message ?? e.body?.error ?? `HTTP ${e.status}`).slice(0, 300) }, code: e.code, network: false, reload: RELOAD_CODES.has(e.code) };
  }
  if (e instanceof TypeError) return { key: "p2.offline", code: "network", network: true, reload: false };
  return { key: "p2.err.generic", params: { msg: e instanceof Error ? e.message.slice(0, 300) : "unknown" }, code: "unknown", network: false, reload: false };
}
