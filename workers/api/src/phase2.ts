/**
 * Phase 2 (AI-assisted review) with preserved H1 / A / H2 provenance.
 *
 *   H1 manual_labels   independent human label (written by /labeling/submit, before any AI exposure)
 *   A  ai_proposals    append-only AI proposals (every generation is its own row)
 *   H2 h2_decisions    immutable, one per (project, participant, unit); snapshots H1 and A
 *
 * Backend-enforced rules (see docs/PROVENANCE.md):
 *  - Phase 2 endpoints refuse to work until an owner/admin opens Phase 2.
 *  - A participant can only read/generate/see a proposal for a unit AFTER submitting their own H1 for it.
 *  - Proposals with labels outside the codebook are stored as `invalid_output` and are never offered.
 *  - H2 rows are immutable; accept/override/bulk_accept are recorded distinctly; bulk acceptance still
 *    writes one row per unit.
 */
import type { Context, Hono } from "hono";
import type { Env } from "./types";
import { getUser } from "./auth";
import { getActiveScheme } from "./db";
import { json, nowIso, parseJsonSafe, uid } from "./utils";
import { LlmError, callerMustUseMock, runProposal } from "./llm";
import { classifyTransition, cohensKappa, TRANSITION_CATEGORIES } from "./transitions";
import { csvCell } from "./exportUtils";
import { getDocumentContext, llmDocumentText } from "./documentContext";

export type Phase2Deps = {
  getMemberRole: (env: Env, projectId: string, userId: string) => Promise<string | null>;
  consumeCustomPromptQuota: (env: Env, projectId: string, itemId: string) => Promise<number | null>;
  appendAudit: (env: Env, projectId: string, userId: string, action: string, resourceType?: string, resourceId?: string, detail?: Record<string, unknown>) => Promise<void>;
};

export type Phase2Settings = {
  /** "mock" = deterministic demonstration provider; "live" = configured external/self-hosted provider */
  llm_provider: "mock" | "live";
  show_ai_explanation: boolean;
  /** shows the model's SELF-REPORTED confidence, labelled as such; never a calibrated probability */
  show_ai_self_confidence: boolean;
  collect_human_explanation: boolean;
  collect_human_confidence: boolean;
  /** explanation required when overriding (default false: never mandatory unless researcher opts in) */
  require_explanation_on_override: boolean;
  /**
   * What the model receives for units imported with a document (essay) mode: "document" = the parent document with
   * the unit marked (bounded by LLM_CONTEXT_MAX_CHARS); "unit" = the unit text only. Units without a parent
   * document always use "unit". The scope actually used is stored on every proposal (ai_proposals.context_scope).
   */
  llm_context_scope: "document" | "unit";
};

export const DEFAULT_PHASE2_SETTINGS: Phase2Settings = {
  llm_provider: "live",
  show_ai_explanation: false,
  show_ai_self_confidence: false,
  collect_human_explanation: false,
  collect_human_confidence: false,
  require_explanation_on_override: false,
  llm_context_scope: "document"
};

const CONDITIONS = ["prompt1", "prompt2", "custom"] as const;
type Condition = (typeof CONDITIONS)[number];
const isCondition = (x: unknown): x is Condition => (CONDITIONS as readonly string[]).includes(String(x));
const MAX_BULK = 500;
const MAX_ACTIVE_MS = 3_600_000;
const MAX_TEXT = 2000;

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function cfgGet(env: Env, projectId: string, key: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT value FROM config WHERE project_id=? AND key=?").bind(projectId, key).first<{ value: string }>();
  return r?.value ?? null;
}
async function cfgSet(env: Env, projectId: string, key: string, value: string) {
  await env.DB.prepare("INSERT INTO config(project_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(project_id,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .bind(projectId, key, value, nowIso()).run();
}

export async function getPhase2Settings(env: Env, projectId: string): Promise<Phase2Settings> {
  return { ...DEFAULT_PHASE2_SETTINGS, ...parseJsonSafe<Partial<Phase2Settings>>(await cfgGet(env, projectId, "phase2_settings"), {}) };
}
export async function isPhase2Open(env: Env, projectId: string): Promise<boolean> {
  return (await cfgGet(env, projectId, "phase2_open")) === "1";
}

/** Public shape of a proposal for participants: respects the project's display settings. */
function publicProposal(p: any, s: Phase2Settings) {
  if (!p) return null;
  return {
    proposal_id: p.proposal_id,
    item_id: p.item_id,
    prompt_condition: p.prompt_condition,
    proposed_label: p.proposed_label,
    provider: p.provider,
    model: p.model,
    is_demo: p.provider === "mock-deterministic",
    created_at: p.created_at,
    context_scope: p.context_scope ?? "unit",
    explanation: s.show_ai_explanation ? p.explanation ?? null : null,
    self_reported_confidence: s.show_ai_self_confidence ? p.self_reported_confidence ?? null : null,
    confidence_note: s.show_ai_self_confidence ? "Model self-report; not a calibrated probability." : null
  };
}

/** Record (append-only) the first time a participant is shown AI output in this project. */
export async function recordExposure(env: Env, projectId: string, userId: string, itemId: string | null) {
  await env.DB.prepare("INSERT OR IGNORE INTO ai_exposures(project_id,user_id,first_exposed_at,first_item_id) VALUES(?,?,?,?)").bind(projectId, userId, nowIso(), itemId).run();
}

export function registerPhase2Routes(app: Hono<{ Bindings: Env }>, deps: Phase2Deps) {
  const base = "/api/projects/:id/phase2";
  const roleOf = (c: Context<{ Bindings: Env }>, projectId: string) => deps.getMemberRole(c.env, projectId, getUser(c).userId);
  const isManager = (r: string | null) => r === "owner" || r === "admin";
  const canCode = (r: string | null) => r === "owner" || r === "admin" || r === "coder";

  async function allowedLabels(env: Env, projectId: string): Promise<Set<string>> {
    const sc = await getActiveScheme(env, projectId);
    return new Set<string>((sc.labels ?? []).map((x: any) => String(x.code)));
  }

  async function latestValidProposal(env: Env, projectId: string, itemId: string, condition: string) {
    return env.DB.prepare(
      "SELECT * FROM ai_proposals WHERE project_id=? AND item_id=? AND prompt_condition=? AND status='valid' ORDER BY created_at DESC, rowid DESC LIMIT 1"
    ).bind(projectId, itemId, condition).first<any>();
  }

  /** The context the model gets for this unit under the project's settings, and the exact document text if any. */
  async function modelContext(env: Env, projectId: string, itemId: string, settings: Phase2Settings): Promise<{ scope: "unit" | "document"; documentText?: string }> {
    if (settings.llm_context_scope !== "document") return { scope: "unit" };
    const ctx = await getDocumentContext(env, projectId, itemId);
    const documentText = ctx ? llmDocumentText(ctx) : "";
    return documentText ? { scope: "document", documentText } : { scope: "unit" };
  }

  async function promptContext(env: Env, projectId: string, condition: Condition, customText: string, scope: "unit" | "document" = "unit") {
    let text = customText;
    let version: number | null = null;
    if (condition !== "custom") {
      const row = await env.DB.prepare("SELECT prompt_text, version FROM prompts WHERE project_id=? AND prompt_key=?").bind(projectId, condition).first<any>();
      text = row?.prompt_text ?? "";
      version = row?.version ?? null;
    }
    const few = await env.DB.prepare(
      "SELECT fs.example_label, fs.note, di.content_text FROM project_few_shot fs LEFT JOIN data_items di ON di.item_id=fs.item_id WHERE fs.project_id=? ORDER BY fs.sort_order LIMIT 8"
    ).bind(projectId).all<any>();
    const fewShotBlock = condition === "prompt2" || condition === "custom"
      ? (few.results ?? []).map((r: any) => `Label ${r.example_label}: ${String(r.content_text ?? "").slice(0, 400)}${r.note ? ` (${r.note})` : ""}`).join("\n")
      : "";
    // the context scope is part of what the model receives, so it is part of the hash (unit scope keeps the pre-0017 hash)
    const sha = await sha256Hex(`${condition}\n${text}\n${fewShotBlock}${scope === "document" ? "\ncontext_scope=document" : ""}`);
    return { text, version, fewShotBlock, sha };
  }

  /** Generate and persist ONE proposal (valid or invalid_output). */
  async function generate(c: Context<{ Bindings: Env }>, projectId: string, itemId: string, condition: Condition, customText: string, settings: Phase2Settings) {
    const item = await c.env.DB.prepare("SELECT content_text FROM data_items WHERE project_id=? AND item_id=?").bind(projectId, itemId).first<any>();
    if (!item) return { status: 404, body: { error: "item_not_found", message: "That text unit does not exist in this project." } };
    const labels = [...(await allowedLabels(c.env, projectId))];
    if (labels.length === 0) return { status: 409, body: { error: "no_codebook", message: "The project has no codebook yet." } };
    const mc = await modelContext(c.env, projectId, itemId, settings);
    const ctx = await promptContext(c.env, projectId, condition, customText, mc.scope);
    let out;
    try {
      const demoCaller = (await c.env.DB.prepare("SELECT demo FROM users WHERE user_id=?").bind(getUser(c).userId).first<{ demo: number }>())?.demo === 1;
      out = await runProposal(c.env, { text: item.content_text, labels, prompt: ctx.text, mode: condition, fewShotBlock: ctx.fewShotBlock || undefined, mock: callerMustUseMock(c.env, { projectProvider: settings.llm_provider, demo: demoCaller }), documentContext: mc.documentText });
    } catch (e) {
      if (e instanceof LlmError) return { status: e.httpStatus, body: { error: e.code, message: e.message } };
      console.error("proposal failed", e);
      return { status: 502, body: { error: "llm_upstream_error", message: "The AI provider failed unexpectedly." } };
    }
    const proposalId = uid("prop_");
    const valid = out.valid && out.label !== null && labels.includes(out.label);
    await c.env.DB.prepare(
      "INSERT INTO ai_proposals(proposal_id,project_id,item_id,prompt_condition,prompt_version,prompt_sha256,provider,model,status,proposed_label,explanation,self_reported_confidence,raw_response,requested_by,created_at,context_scope) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(proposalId, projectId, itemId, condition, ctx.version, ctx.sha, out.provider, out.model, valid ? "valid" : "invalid_output", valid ? out.label : null, out.reasoning, out.confidence, out.raw.slice(0, 4000), getUser(c).userId, nowIso(), mc.scope).run();
    if (!valid) {
      return { status: 502, body: { error: "invalid_model_output", message: "The AI provider answered with something that is not one of the codebook labels, so it was not used. The raw response was kept for auditing.", proposal_id: proposalId } };
    }
    const row = await c.env.DB.prepare("SELECT * FROM ai_proposals WHERE proposal_id=?").bind(proposalId).first<any>();
    return { status: 200, body: { proposal: publicProposal(row, settings), reused: false } };
  }

  // ---------- state & settings ----------
  app.get(`${base}/state`, async (c) => {
    const projectId = c.req.param("id");
    const user = getUser(c);
    const [open, settings, openedAt] = await Promise.all([isPhase2Open(c.env, projectId), getPhase2Settings(c.env, projectId), cfgGet(c.env, projectId, "phase2_opened_at")]);
    const [items, h1, h2] = await Promise.all([
      c.env.DB.prepare("SELECT COUNT(*) AS n FROM data_items WHERE project_id=?").bind(projectId).first<any>(),
      c.env.DB.prepare("SELECT COUNT(*) AS n FROM manual_labels WHERE project_id=? AND user_id=? AND phase='normal'").bind(projectId, user.userId).first<any>(),
      c.env.DB.prepare("SELECT COUNT(*) AS n FROM h2_decisions WHERE project_id=? AND user_id=?").bind(projectId, user.userId).first<any>()
    ]);
    const role = await roleOf(c, projectId);
    return json(c, {
      open, opened_at: openedAt, settings, role,
      conditions: CONDITIONS,
      demo_mode: settings.llm_provider === "mock" || c.env.LLM_FORCE_MOCK === "true",
      my: { total_units: Number(items?.n ?? 0), h1_done: Number(h1?.n ?? 0), h2_done: Number(h2?.n ?? 0), h2_pending: Math.max(0, Number(h1?.n ?? 0) - Number(h2?.n ?? 0)) }
    });
  });

  app.post(`${base}/settings`, async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return json(c, { error: "forbidden_role", message: "Only owners and admins can change Phase 2 settings." }, 403);
    const body = (await c.req.json<any>().catch(() => null)) ?? {};
    const cur = await getPhase2Settings(c.env, projectId);
    const next: Phase2Settings = { ...cur };
    if (body.llm_provider !== undefined) {
      if (body.llm_provider !== "mock" && body.llm_provider !== "live") return json(c, { error: "invalid_setting", field: "llm_provider", message: 'llm_provider must be "mock" or "live".' }, 400);
      next.llm_provider = body.llm_provider;
    }
    for (const k of ["show_ai_explanation", "show_ai_self_confidence", "collect_human_explanation", "collect_human_confidence", "require_explanation_on_override"] as const) {
      if (body[k] !== undefined) {
        if (typeof body[k] !== "boolean") return json(c, { error: "invalid_setting", field: k, message: `${k} must be true or false.` }, 400);
        next[k] = body[k];
      }
    }
    if (body.llm_context_scope !== undefined) {
      if (body.llm_context_scope !== "document" && body.llm_context_scope !== "unit") return json(c, { error: "invalid_setting", field: "llm_context_scope", message: 'llm_context_scope must be "document" or "unit".' }, 400);
      next.llm_context_scope = body.llm_context_scope;
    }
    if (next.require_explanation_on_override && !next.collect_human_explanation) next.collect_human_explanation = true;
    await cfgSet(c.env, projectId, "phase2_settings", JSON.stringify(next));
    await deps.appendAudit(c.env, projectId, getUser(c).userId, "phase2.settings", "project", projectId, next as any);
    return json(c, { ok: true, settings: next });
  });

  app.post(`${base}/open`, async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return json(c, { error: "forbidden_role", message: "Only owners and admins can open or close Phase 2." }, 403);
    const body = (await c.req.json<any>().catch(() => null)) ?? {};
    if (typeof body.open !== "boolean") return json(c, { error: "invalid_setting", field: "open", message: '"open" must be true or false.' }, 400);
    if (body.open) {
      const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM data_items WHERE project_id=?").bind(projectId).first<any>();
      if (Number(n?.n ?? 0) === 0) return json(c, { error: "no_units", message: "Import data before opening Phase 2." }, 409);
      if ((await allowedLabels(c.env, projectId)).size === 0) return json(c, { error: "no_codebook", message: "Define a codebook before opening Phase 2." }, 409);
      if ((await cfgGet(c.env, projectId, "phase2_opened_at")) === null) await cfgSet(c.env, projectId, "phase2_opened_at", nowIso());
    }
    await cfgSet(c.env, projectId, "phase2_open", body.open ? "1" : "0");
    await deps.appendAudit(c.env, projectId, getUser(c).userId, body.open ? "phase2.open" : "phase2.close", "project", projectId);
    return json(c, { ok: true, open: body.open });
  });

  // ---------- participant: proposals ----------
  app.post(`${base}/proposal`, async (c) => {
    const projectId = c.req.param("id");
    const user = getUser(c);
    if (!canCode(await roleOf(c, projectId))) return json(c, { error: "forbidden_role" }, 403);
    if (!(await isPhase2Open(c.env, projectId))) return json(c, { error: "phase2_closed", message: "Phase 2 (AI-assisted review) is not open yet." }, 403);
    const body = (await c.req.json<any>().catch(() => null)) ?? {};
    if (!body.item_id || typeof body.item_id !== "string") return json(c, { error: "missing_field", field: "item_id" }, 400);
    if (!isCondition(body.prompt_condition)) return json(c, { error: "invalid_condition", message: `prompt_condition must be one of ${CONDITIONS.join(", ")}.` }, 400);
    const condition = body.prompt_condition as Condition;
    const h1 = await c.env.DB.prepare("SELECT label FROM manual_labels WHERE project_id=? AND user_id=? AND item_id=? AND phase='normal'").bind(projectId, user.userId, body.item_id).first<any>();
    if (!h1) return json(c, { error: "h1_required", message: "Submit your own label for this unit first (Phase 1); AI suggestions are only shown after that." }, 403);
    const settings = await getPhase2Settings(c.env, projectId);
    let customText = "";
    if (condition === "custom") {
      customText = String(body.custom_prompt_text ?? "").trim();
      if (!customText) return json(c, { error: "missing_field", field: "custom_prompt_text", message: "Enter your custom prompt." }, 400);
      if (customText.length > MAX_TEXT) return json(c, { error: "text_too_long", field: "custom_prompt_text", message: `Custom prompts are limited to ${MAX_TEXT} characters.` }, 400);
    }
    const ctx = await promptContext(c.env, projectId, condition, customText, (await modelContext(c.env, projectId, body.item_id, settings)).scope);
    if (!body.regenerate) {
      const demoCaller = (await c.env.DB.prepare("SELECT demo FROM users WHERE user_id=?").bind(user.userId).first<{ demo: number }>())?.demo === 1;
      const isMock = callerMustUseMock(c.env, { projectProvider: settings.llm_provider, demo: demoCaller });
      const existing = await c.env.DB.prepare(
        "SELECT * FROM ai_proposals WHERE project_id=? AND item_id=? AND prompt_condition=? AND prompt_sha256=? AND status='valid' AND ((provider='mock-deterministic')=?) ORDER BY created_at DESC, rowid DESC LIMIT 1"
      ).bind(projectId, body.item_id, condition, ctx.sha, isMock ? 1 : 0).first<any>();
      if (existing) { await recordExposure(c.env, projectId, user.userId, body.item_id); return json(c, { proposal: publicProposal(existing, settings), reused: true }); }
    }
    if (condition === "custom") {
      const q = await deps.consumeCustomPromptQuota(c.env, projectId, body.item_id);
      if (q === null) return json(c, { error: "custom_limit_exceeded", message: "The custom-prompt limit for this unit has been reached." }, 429);
    }
    const r = await generate(c, projectId, body.item_id, condition, customText, settings);
    if (r.status === 200) await recordExposure(c.env, projectId, user.userId, body.item_id);
    return json(c, r.body, r.status);
  });

  /** Owner/admin: pre-generate proposals so participants do not wait. Not visible to anyone before their own H1. */
  app.post(`${base}/proposals/generate-batch`, async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return json(c, { error: "forbidden_role" }, 403);
    const body = (await c.req.json<any>().catch(() => null)) ?? {};
    if (!isCondition(body.prompt_condition) || body.prompt_condition === "custom") return json(c, { error: "invalid_condition", message: "Batch generation supports prompt1 and prompt2." }, 400);
    const settings = await getPhase2Settings(c.env, projectId);
    const ids: string[] = Array.isArray(body.item_ids) && body.item_ids.length
      ? body.item_ids.map(String).slice(0, 200)
      : ((await c.env.DB.prepare("SELECT item_id FROM data_items WHERE project_id=? ORDER BY ordering LIMIT 200").bind(projectId).all<any>()).results ?? []).map((r: any) => r.item_id);
    const results: Array<{ item_id: string; ok: boolean; error?: string }> = [];
    for (let i = 0; i < ids.length; i += 5) {
      const settled = await Promise.all(ids.slice(i, i + 5).map(async (itemId) => {
        if (!body.regenerate && await latestValidProposal(c.env, projectId, itemId, body.prompt_condition)) return { item_id: itemId, ok: true };
        const r = await generate(c, projectId, itemId, body.prompt_condition, "", settings);
        return r.status === 200 ? { item_id: itemId, ok: true } : { item_id: itemId, ok: false, error: (r.body as any).error };
      }));
      results.push(...settled);
    }
    return json(c, { total: results.length, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok), });
  });

  // ---------- participant: review list / decisions ----------
  app.get(`${base}/units`, async (c) => {
    const projectId = c.req.param("id");
    const user = getUser(c);
    if (!(await isPhase2Open(c.env, projectId))) return json(c, { error: "phase2_closed", message: "Phase 2 (AI-assisted review) is not open yet." }, 403);
    const condition = c.req.query("condition") ?? "prompt1";
    if (!isCondition(condition)) return json(c, { error: "invalid_condition" }, 400);
    const settings = await getPhase2Settings(c.env, projectId);
    // Only units for which the caller has already submitted H1.
    const rows = await c.env.DB.prepare(
      `SELECT di.item_id, di.ordering, di.content_text, di.parent_doc_id, di.chunk_index, ml.label AS h1_label,
              d.decision_id, d.final_label, d.interaction_type, d.proposal_id AS decided_proposal_id, d.prompt_condition AS decided_condition,
              (SELECT p.proposal_id FROM ai_proposals p WHERE p.project_id=di.project_id AND p.item_id=di.item_id AND p.prompt_condition=? AND p.status='valid' ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1) AS proposal_id
       FROM manual_labels ml
       JOIN data_items di ON di.project_id=ml.project_id AND di.item_id=ml.item_id
       LEFT JOIN h2_decisions d ON d.project_id=ml.project_id AND d.user_id=ml.user_id AND d.item_id=ml.item_id
       WHERE ml.project_id=? AND ml.user_id=? AND ml.phase='normal'
       ORDER BY di.ordering LIMIT 1000`
    ).bind(condition, projectId, user.userId).all<any>();
    const props = new Map<string, any>();
    for (const r of rows.results ?? []) {
      if (r.proposal_id && !props.has(r.proposal_id)) props.set(r.proposal_id, await c.env.DB.prepare("SELECT * FROM ai_proposals WHERE proposal_id=?").bind(r.proposal_id).first<any>());
    }
    const units = (rows.results ?? []).map((r: any) => ({
      item_id: r.item_id, ordering: r.ordering, text: r.content_text, h1_label: r.h1_label,
      doc_id: r.parent_doc_id ?? null, unit_index: r.parent_doc_id ? r.chunk_index : null,
      proposal: publicProposal(props.get(r.proposal_id), settings),
      decision: r.decision_id ? { decision_id: r.decision_id, final_label: r.final_label, interaction_type: r.interaction_type, proposal_id: r.decided_proposal_id, prompt_condition: r.decided_condition } : null
    }));
    const shown = units.find((u) => u.proposal);
    if (shown) await recordExposure(c.env, projectId, user.userId, shown.item_id);
    return json(c, { condition, units, pending: units.filter((u) => !u.decision).length });
  });

  async function validateDecisionCommon(c: Context<{ Bindings: Env }>, projectId: string): Promise<{ error: Response } | { settings: Phase2Settings }> {
    if (!canCode(await roleOf(c, projectId))) return { error: json(c, { error: "forbidden_role" }, 403) };
    if (!(await isPhase2Open(c.env, projectId))) return { error: json(c, { error: "phase2_closed", message: "Phase 2 (AI-assisted review) is not open." }, 403) };
    return { settings: await getPhase2Settings(c.env, projectId) };
  }

  const cleanActive = (v: unknown): number | null | "bad" => {
    if (v === undefined || v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_ACTIVE_MS) return "bad";
    return Math.round(v);
  };

  app.post(`${base}/decide`, async (c) => {
    const projectId = c.req.param("id");
    const user = getUser(c);
    const pre = await validateDecisionCommon(c, projectId);
    if ("error" in pre) return pre.error;
    const settings = pre.settings;
    const b = (await c.req.json<any>().catch(() => null)) ?? {};
    for (const f of ["item_id", "proposal_id", "action"]) if (!b[f] || typeof b[f] !== "string") return json(c, { error: "missing_field", field: f, message: `"${f}" is required.` }, 400);
    if (b.action !== "accept" && b.action !== "override") return json(c, { error: "invalid_action", message: 'action must be "accept" or "override".' }, 400);
    const active = cleanActive(b.active_ms);
    if (active === "bad") return json(c, { error: "invalid_field", field: "active_ms", message: `active_ms must be a number between 0 and ${MAX_ACTIVE_MS}.` }, 400);
    const crid = typeof b.client_request_id === "string" && b.client_request_id.length <= 100 ? b.client_request_id : null;
    const h1 = await c.env.DB.prepare("SELECT label FROM manual_labels WHERE project_id=? AND user_id=? AND item_id=? AND phase='normal'").bind(projectId, user.userId, b.item_id).first<any>();
    if (!h1) return json(c, { error: "h1_required", message: "You have not submitted your own label for this unit." }, 403);
    const prop = await c.env.DB.prepare("SELECT * FROM ai_proposals WHERE proposal_id=? AND project_id=? AND item_id=?").bind(b.proposal_id, projectId, b.item_id).first<any>();
    if (!prop) return json(c, { error: "proposal_not_found", message: "That proposal does not belong to this unit." }, 404);
    if (prop.status !== "valid") return json(c, { error: "proposal_invalid", message: "That AI output was not a valid codebook label and cannot be accepted." }, 409);
    const labels = await allowedLabels(c.env, projectId);
    let finalLabel = prop.proposed_label as string;
    if (b.action === "override") {
      finalLabel = String(b.final_label ?? "");
      if (!labels.has(finalLabel)) return json(c, { error: "invalid_label", field: "final_label", message: `"${finalLabel}" is not in the codebook (${[...labels].join(", ")}).` }, 400);
      if (finalLabel === prop.proposed_label) return json(c, { error: "override_equals_proposal", message: "To keep the AI's label use Accept; Override must choose a different label." }, 400);
      if (settings.require_explanation_on_override && !String(b.explanation ?? "").trim()) return json(c, { error: "explanation_required", field: "explanation", message: "This project requires a short explanation when you change the AI's label." }, 400);
    } else if (b.final_label !== undefined && b.final_label !== prop.proposed_label) {
      return json(c, { error: "accept_label_mismatch", message: "Accept keeps the AI label; use action=override to choose another." }, 400);
    }
    if (!labels.has(finalLabel)) return json(c, { error: "invalid_label", message: "The proposed label is no longer in the codebook." }, 409);
    let explanation: string | null = null;
    if (b.explanation !== undefined && b.explanation !== null && String(b.explanation).trim() !== "") {
      if (!settings.collect_human_explanation) return json(c, { error: "feature_disabled", field: "explanation", message: "Human explanations are not enabled for this project." }, 400);
      explanation = String(b.explanation).trim();
      if (explanation.length > MAX_TEXT) return json(c, { error: "text_too_long", field: "explanation" }, 400);
    }
    let conf: number | null = null;
    if (b.confidence !== undefined && b.confidence !== null) {
      if (!settings.collect_human_confidence) return json(c, { error: "feature_disabled", field: "confidence", message: "Confidence ratings are not enabled for this project." }, 400);
      if (!Number.isInteger(b.confidence) || b.confidence < 1 || b.confidence > 5) return json(c, { error: "invalid_field", field: "confidence", message: "confidence must be an integer from 1 to 5." }, 400);
      conf = b.confidence;
    }
    const decisionId = uid("h2_");
    try {
      await c.env.DB.prepare(
        "INSERT INTO h2_decisions(decision_id,project_id,user_id,item_id,proposal_id,prompt_condition,h1_label,proposed_label,final_label,interaction_type,bulk_batch_id,active_ms,human_explanation,human_confidence,client_request_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(decisionId, projectId, user.userId, b.item_id, prop.proposal_id, prop.prompt_condition, h1.label, prop.proposed_label, finalLabel, b.action, null, active, explanation, conf, crid, nowIso()).run();
    } catch (e) {
      const existing = await c.env.DB.prepare("SELECT * FROM h2_decisions WHERE project_id=? AND user_id=? AND item_id=?").bind(projectId, user.userId, b.item_id).first<any>();
      if (existing) {
        if (crid && existing.client_request_id === crid) {
          const same = existing.proposal_id === prop.proposal_id && existing.interaction_type === b.action && existing.final_label === finalLabel;
          if (!same) return json(c, { error: "idempotency_conflict", message: "This request id was already used for a different decision. Nothing was changed.", decision: publicDecision(existing) }, 409);
          return json(c, { ok: true, idempotent: true, decision: publicDecision(existing) });
        }
        return json(c, { error: "already_decided", message: "You have already submitted a final decision for this unit; it cannot be changed.", decision: publicDecision(existing) }, 409);
      }
      console.error("h2 insert failed", e);
      return json(c, { error: "database_write_failed", message: "Saving failed; nothing was recorded. Please retry." }, 500);
    }
    return json(c, { ok: true, idempotent: false, decision: publicDecision(await c.env.DB.prepare("SELECT * FROM h2_decisions WHERE decision_id=?").bind(decisionId).first<any>()) });
  });

  /**
   * Accept All. The client sends EXACTLY what it displayed: items=[{item_id, proposal_id}, ...].
   * The server accepts those proposals (not "the latest ones") and only if every single one is still valid:
   * any stale, foreign, duplicate, already-decided, invalid or wrong-condition entry rejects the whole batch (nothing written).
   */
  app.post(`${base}/accept-all`, async (c) => {
    const projectId = c.req.param("id");
    const user = getUser(c);
    const pre = await validateDecisionCommon(c, projectId);
    if ("error" in pre) return pre.error;
    const b = (await c.req.json<any>().catch(() => null)) ?? {};
    if (!isCondition(b.prompt_condition)) return json(c, { error: "invalid_condition" }, 400);
    if (!Array.isArray(b.items) || b.items.length < 1) return json(c, { error: "missing_field", field: "items", message: "Send the list of {item_id, proposal_id} you were shown so a stale screen cannot accept anything you did not see." }, 400);
    if (b.items.length > MAX_BULK) return json(c, { error: "too_many_units", message: `Accept All handles at most ${MAX_BULK} units at a time.` }, 400);
    if (b.expected_count !== undefined && b.expected_count !== b.items.length) return json(c, { error: "count_mismatch", message: `expected_count (${b.expected_count}) does not match the ${b.items.length} item(s) sent.`, eligible: b.items.length }, 409);
    const items: Array<{ item_id: string; proposal_id: string }> = [];
    const seen = new Set<string>();
    for (const it of b.items) {
      if (!it || typeof it.item_id !== "string" || typeof it.proposal_id !== "string") return json(c, { error: "invalid_field", field: "items", message: "Every entry needs item_id and proposal_id." }, 400);
      if (seen.has(it.item_id)) return json(c, { error: "duplicate_item", message: `Unit ${it.item_id} appears more than once.`, item_id: it.item_id }, 400);
      seen.add(it.item_id);
      items.push({ item_id: it.item_id, proposal_id: it.proposal_id });
    }
    const crid = typeof b.client_request_id === "string" && b.client_request_id.length <= 100 ? b.client_request_id : null;
    const fingerprint = await sha256Hex(b.prompt_condition + "\n" + items.map((i) => `${i.item_id}=${i.proposal_id}`).sort().join("\n"));
    if (crid) {
      const prior = await c.env.DB.prepare("SELECT * FROM bulk_accept_batches WHERE project_id=? AND user_id=? AND client_request_id=?").bind(projectId, user.userId, crid).first<any>();
      if (prior) {
        const priorItems: string[] = parseJsonSafe(prior.item_ids_json, []);
        const priorProps: string[] = parseJsonSafe(prior.proposal_ids_json, []);
        const priorFp = await sha256Hex(prior.prompt_condition + "\n" + priorItems.map((id, i) => `${id}=${priorProps[i]}`).sort().join("\n"));
        if (priorFp !== fingerprint) return json(c, { error: "idempotency_conflict", message: "This request id was already used for a different batch. Nothing was changed.", batch_id: prior.batch_id }, 409);
        return json(c, { ok: true, idempotent: true, batch_id: prior.batch_id, accepted: prior.item_count, item_ids: priorItems });
      }
    }
    const labelsOk = await allowedLabels(c.env, projectId);
    const checked: Array<{ item_id: string; proposal_id: string; h1_label: string; proposed_label: string; prompt_condition: string }> = [];
    const problems: Array<{ item_id: string; reason: string }> = [];
    for (const it of items) {
      const [h1, dec, prop] = await Promise.all([
        c.env.DB.prepare("SELECT label FROM manual_labels WHERE project_id=? AND user_id=? AND item_id=? AND phase='normal'").bind(projectId, user.userId, it.item_id).first<any>(),
        c.env.DB.prepare("SELECT 1 AS x FROM h2_decisions WHERE project_id=? AND user_id=? AND item_id=?").bind(projectId, user.userId, it.item_id).first<any>(),
        c.env.DB.prepare("SELECT proposal_id, item_id, status, proposed_label, prompt_condition FROM ai_proposals WHERE proposal_id=? AND project_id=?").bind(it.proposal_id, projectId).first<any>()
      ]);
      if (!h1) problems.push({ item_id: it.item_id, reason: "h1_required" });
      else if (dec) problems.push({ item_id: it.item_id, reason: "already_decided" });
      else if (!prop || prop.item_id !== it.item_id) problems.push({ item_id: it.item_id, reason: "proposal_not_found" });
      else if (prop.status !== "valid") problems.push({ item_id: it.item_id, reason: "proposal_invalid" });
      else if (prop.prompt_condition !== b.prompt_condition) problems.push({ item_id: it.item_id, reason: "condition_mismatch" });
      else if (!labelsOk.has(prop.proposed_label)) problems.push({ item_id: it.item_id, reason: "label_not_in_codebook" });
      else checked.push({ item_id: it.item_id, proposal_id: it.proposal_id, h1_label: h1.label, proposed_label: prop.proposed_label, prompt_condition: prop.prompt_condition });
    }
    if (problems.length) {
      return json(c, { error: "batch_rejected", message: `Nothing was accepted: ${problems.length} of ${items.length} unit(s) cannot be accepted as shown. Reload the list and review again.`, problems: problems.slice(0, 50), problem_count: problems.length }, 409);
    }
    const batchId = uid("batch_");
    const now = nowIso();
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare("INSERT INTO bulk_accept_batches(batch_id,project_id,user_id,prompt_condition,item_count,item_ids_json,proposal_ids_json,client_request_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(batchId, projectId, user.userId, b.prompt_condition, checked.length, JSON.stringify(checked.map((r) => r.item_id)), JSON.stringify(checked.map((r) => r.proposal_id)), crid, now)
    ];
    for (const r of checked) {
      stmts.push(c.env.DB.prepare(
        "INSERT INTO h2_decisions(decision_id,project_id,user_id,item_id,proposal_id,prompt_condition,h1_label,proposed_label,final_label,interaction_type,bulk_batch_id,active_ms,human_explanation,human_confidence,client_request_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(uid("h2_"), projectId, user.userId, r.item_id, r.proposal_id, r.prompt_condition, r.h1_label, r.proposed_label, r.proposed_label, "bulk_accept", batchId, null, null, null, null, now));
    }
    try {
      await c.env.DB.batch(stmts); // one atomic batch: all units or none
    } catch (e) {
      console.error("accept-all failed", e);
      return json(c, { error: "conflict_retry", message: "Another change happened at the same time, so nothing was accepted. Reload and try again." }, 409);
    }
    await deps.appendAudit(c.env, projectId, user.userId, "phase2.accept_all", "batch", batchId, { count: checked.length, prompt_condition: b.prompt_condition });
    return json(c, { ok: true, idempotent: false, batch_id: batchId, accepted: checked.length, item_ids: checked.map((r) => r.item_id) });
  });

  // ---------- manager: dashboard & provenance export ----------
  app.get(`${base}/dashboard`, async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return json(c, { error: "forbidden_role" }, 403);
    const rows = await loadProvenanceRows(c.env, projectId);
    return json(c, buildDashboard(rows, await pseudonymMap(projectId, rows), await isPhase2Open(c.env, projectId), await getPhase2Settings(c.env, projectId), c.env));
  });

  app.get(`/api/projects/:id/export/provenance`, async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return json(c, { error: "forbidden_role", message: "Only owners and admins can export data." }, 403);
    const format = (c.req.query("format") ?? "csv").toLowerCase();
    const table = c.req.query("table") ?? "units";
    const includeText = c.req.query("include_text") === "1";
    const identify = c.req.query("identify") === "1";
    if (!["csv", "jsonl", "json"].includes(format)) return json(c, { error: "unsupported_export_format", message: "format must be csv, jsonl or json." }, 400);
    if (!["units", "proposals", "legacy", "reannotations"].includes(table)) return json(c, { error: "invalid_table", message: "table must be units, proposals, legacy or reannotations." }, 400);
    let records: Array<Record<string, unknown>>;
    if (table === "units") {
      const rows = await loadProvenanceRows(c.env, projectId);
      const pm = await pseudonymMap(projectId, rows);
      const openedAt = await cfgGet(c.env, projectId, "phase2_opened_at");
      records = rows.map((r) => provenanceRecord(r, pm, includeText, identify, openedAt));
    } else if (table === "legacy") {
      // Records created before provenance tracking, passed through unchanged. Nothing is inferred: whether a human
      // saw the AI label first, accepted it, or later changed it is UNKNOWN for these rows.
      const rs = await c.env.DB.prepare("SELECT item_id, phase, mode, predicted_label, accepted_label, model, created_at FROM llm_labels WHERE project_id=? ORDER BY created_at, item_id, mode").bind(projectId).all<any>();
      records = (rs.results ?? []).map((l: any) => ({ ...l, record_origin: "legacy_pre_provenance", interaction_type: "unknown_legacy", h1_known: 0, h2_known: 0, transition_category: "" }));
    } else if (table === "reannotations") {
      const pm = new Map<string, string>();
      const rs = await c.env.DB.prepare("SELECT r.*, u.email FROM reannotations r LEFT JOIN users u ON u.user_id=r.user_id WHERE r.project_id=? ORDER BY r.created_at, r.rowid").bind(projectId).all<any>();
      for (const r of rs.results ?? []) if (!pm.has(r.user_id)) pm.set(r.user_id, await pseudonym(projectId, r.user_id));
      records = (rs.results ?? []).map((r: any) => ({
        reannotation_id: r.reannotation_id, run_id: r.run_id, participant_id: pm.get(r.user_id), item_id: r.item_id, kind: r.kind, label: r.label,
        prior_h1_label: r.prior_h1_label ?? "", prior_h2_label: r.prior_h2_label ?? "", codebook_version: r.codebook_version, note: r.note ?? "", active_ms: r.active_ms ?? "", created_at: r.created_at,
        ...(identify ? { participant_email: r.email ?? "" } : {})
      }));
    } else {
      const rs = await c.env.DB.prepare("SELECT * FROM ai_proposals WHERE project_id=? ORDER BY created_at, rowid").bind(projectId).all<any>();
      records = (rs.results ?? []).map((p: any) => ({
        proposal_id: p.proposal_id, item_id: p.item_id, prompt_condition: p.prompt_condition, prompt_version: p.prompt_version, prompt_sha256: p.prompt_sha256,
        context_scope: p.context_scope ?? "unit",
        provider: p.provider, model: p.model, is_demo: p.provider === "mock-deterministic" ? 1 : 0, status: p.status, proposed_label: p.proposed_label,
        ai_explanation: p.explanation, ai_self_reported_confidence: p.self_reported_confidence, created_at: p.created_at
      }));
    }
    const fname = `${projectId}-provenance-${table}.${format === "jsonl" ? "jsonl" : format}`;
    if (format === "json") return new Response(JSON.stringify({ schema: "mnotation.provenance.v1", table, records }, null, 1), { headers: { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="${fname}"` } });
    if (format === "jsonl") return new Response(records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : ""), { headers: { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="${fname}"` } });
    const cols = records.length ? Object.keys(records[0]) : (table === "units" ? PROVENANCE_COLUMNS : ["proposal_id"]);
    const csv = [cols.join(","), ...records.map((r) => cols.map((k) => csvCell(r[k])).join(","))].join("\r\n") + "\r\n";
    return new Response("\ufeff" + csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${fname}"` } });
  });
}

function publicDecision(d: any) {
  return d && {
    decision_id: d.decision_id, item_id: d.item_id, proposal_id: d.proposal_id, prompt_condition: d.prompt_condition,
    h1_label: d.h1_label, proposed_label: d.proposed_label, final_label: d.final_label, interaction_type: d.interaction_type,
    bulk_batch_id: d.bulk_batch_id, active_ms: d.active_ms, created_at: d.created_at
  };
}

type ProvRow = {
  user_id: string; email: string | null; item_id: string; ordering: number; content_text: string; parent_doc_id: string | null; chunk_index: number | null; meta_json: string | null; context_scope: string | null;
  h1_label: string; h1_created_at: string; h1_scheme_version: number;
  decision_id: string | null; proposal_id: string | null; prompt_condition: string | null; proposed_label: string | null;
  final_label: string | null; interaction_type: string | null; bulk_batch_id: string | null; active_ms: number | null;
  human_explanation: string | null; human_confidence: number | null; h2_created_at: string | null;
  provider: string | null; model: string | null; proposal_created_at: string | null; proposal_status: string | null;
  h1_snapshot: string | null;
  first_exposed_at: string | null; project_schema: number | null; legacy_llm_exists: number;
};

async function loadProvenanceRows(env: Env, projectId: string): Promise<ProvRow[]> {
  const rs = await env.DB.prepare(
    `SELECT ml.user_id, u.email, ml.item_id, di.ordering, di.content_text, di.parent_doc_id, di.chunk_index, di.meta_json, p.context_scope,
            ml.label AS h1_label, ml.created_at AS h1_created_at, ml.scheme_version AS h1_scheme_version,
            d.decision_id, d.proposal_id, d.prompt_condition, d.proposed_label, d.final_label, d.interaction_type, d.bulk_batch_id,
            d.active_ms, d.human_explanation, d.human_confidence, d.created_at AS h2_created_at, d.h1_label AS h1_snapshot,
            p.provider, p.model, p.created_at AS proposal_created_at, p.status AS proposal_status,
            (SELECT e.first_exposed_at FROM ai_exposures e WHERE e.project_id=ml.project_id AND e.user_id=ml.user_id) AS first_exposed_at,
            (SELECT pr.provenance_schema FROM projects pr WHERE pr.project_id=ml.project_id) AS project_schema,
            EXISTS(SELECT 1 FROM llm_labels ll WHERE ll.project_id=ml.project_id AND ll.item_id=ml.item_id) AS legacy_llm_exists
     FROM manual_labels ml
     JOIN data_items di ON di.project_id=ml.project_id AND di.item_id=ml.item_id
     LEFT JOIN users u ON u.user_id=ml.user_id
     LEFT JOIN h2_decisions d ON d.project_id=ml.project_id AND d.user_id=ml.user_id AND d.item_id=ml.item_id
     LEFT JOIN ai_proposals p ON p.proposal_id=d.proposal_id
     WHERE ml.project_id=? AND ml.phase='normal'
     ORDER BY ml.user_id, di.ordering`
  ).bind(projectId).all<ProvRow>();
  return rs.results ?? [];
}

function parseSourceId(meta: string | null): string {
  try { const v = JSON.parse(meta ?? "{}")?.source_id; return v == null ? "" : String(v); } catch { return ""; }
}

async function pseudonym(projectId: string, userId: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${projectId}|${userId}`));
  return "P_" + [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const PROVENANCE_COLUMNS = [
  "participant_id", "item_id", "item_order", "source_id", "doc_id", "unit_index_in_doc", "unit_text",
  "h1_label", "h1_submitted_at", "h1_codebook_version", "h1_before_phase2_open", "h1_independence", "first_ai_exposure_at", "legacy_project",
  "proposal_id", "prompt_condition", "context_scope", "provider", "is_demo", "model", "proposal_created_at", "ai_label",
  "h2_status", "h2_label", "h2_submitted_at", "interaction_type", "bulk_batch_id", "active_ms",
  "human_explanation", "human_confidence", "transition_code", "transition_category", "complete", "incomplete_reason"
];

async function pseudonymMap(projectId: string, rows: ProvRow[]): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  for (const u of new Set(rows.map((r) => r.user_id))) m.set(u, await pseudonym(projectId, u));
  return m;
}

export type H1Independence = "no_ai_exposure_recorded" | "before_first_ai_exposure" | "after_first_ai_exposure" | "unverified_legacy";
/**
 * Unit-level and session-level independence of H1, stated explicitly and never inferred from H2:
 *  - before_first_ai_exposure / no_ai_exposure_recorded: the participant had not been shown any AI output when they submitted this H1.
 *  - after_first_ai_exposure: H1 was submitted LATE, after the participant had already seen AI output on other units.
 *    Unit-level independence still holds (this unit's AI was not shown before this H1) but session-wide independence does not.
 *  - unverified_legacy: project predates provenance tracking and the unit had a legacy LLM record.
 */
export function h1Independence(r: Pick<ProvRow, "h1_created_at" | "first_exposed_at" | "project_schema" | "legacy_llm_exists">): H1Independence {
  if (r.project_schema === null && r.legacy_llm_exists) return "unverified_legacy";
  if (!r.first_exposed_at) return "no_ai_exposure_recorded";
  return r.h1_created_at < r.first_exposed_at ? "before_first_ai_exposure" : "after_first_ai_exposure";
}

function provenanceRecord(r: ProvRow, pseudo: Map<string, string>, includeText: boolean, identify: boolean, openedAt: string | null): Record<string, unknown> {
  const t = classifyTransition(r.h1_label, r.proposed_label, r.final_label);
  const decided = r.decision_id !== null;
  const rec: Record<string, unknown> = {
    participant_id: pseudo.get(r.user_id) ?? "",
    item_id: r.item_id, item_order: r.ordering, source_id: parseSourceId(r.meta_json), doc_id: r.parent_doc_id ?? "", unit_index_in_doc: r.parent_doc_id ? r.chunk_index ?? "" : "", unit_text: includeText ? r.content_text : "",
    h1_label: r.h1_label, h1_submitted_at: r.h1_created_at, h1_codebook_version: r.h1_scheme_version,
    h1_before_phase2_open: openedAt === null || r.h1_created_at < openedAt ? 1 : 0,
    h1_independence: h1Independence(r), first_ai_exposure_at: r.first_exposed_at ?? "", legacy_project: r.project_schema === null ? 1 : 0,
    proposal_id: r.proposal_id ?? "", prompt_condition: r.prompt_condition ?? "", context_scope: r.proposal_id ? r.context_scope ?? "unit" : "", provider: r.provider ?? "",
    is_demo: r.provider === "mock-deterministic" ? 1 : r.provider ? 0 : "", model: r.model ?? "", proposal_created_at: r.proposal_created_at ?? "", ai_label: r.proposed_label ?? "",
    h2_status: decided ? "submitted" : "missing", h2_label: r.final_label ?? "", h2_submitted_at: r.h2_created_at ?? "",
    interaction_type: r.interaction_type ?? "", bulk_batch_id: r.bulk_batch_id ?? "", active_ms: r.active_ms ?? "",
    human_explanation: r.human_explanation ?? "", human_confidence: r.human_confidence ?? "",
    transition_code: t.code ?? "", transition_category: t.category ?? "", complete: t.category ? 1 : 0, incomplete_reason: t.category ? "" : (t as any).reason
  };
  if (identify) rec.participant_email = r.email ?? "";
  return rec;
}

function buildDashboard(rows: ProvRow[], pseudo: Map<string, string>, open: boolean, settings: Phase2Settings, env: Env) {
  const independence: Record<string, number> = { no_ai_exposure_recorded: 0, before_first_ai_exposure: 0, after_first_ai_exposure: 0, unverified_legacy: 0 };
  for (const r of rows) independence[h1Independence(r)]++;
  const perUser = new Map<string, any>();
  const cat: Record<string, number> = Object.fromEntries(TRANSITION_CATEGORIES.map((k) => [k, 0]));
  const byCond: Record<string, number> = {};
  const byInteraction: Record<string, number> = { accept: 0, override: 0, bulk_accept: 0 };
  const pairsH1A: Array<[string, string]> = [];
  const pairsH2A: Array<[string, string]> = [];
  for (const r of rows) {
    const u = perUser.get(r.user_id) ?? { participant_id: pseudo.get(r.user_id) ?? "", h1: 0, h2: 0, accept: 0, override: 0, bulk_accept: 0 };
    u.h1++;
    if (r.decision_id) {
      u.h2++;
      u[r.interaction_type as string]++;
      byInteraction[r.interaction_type as string]++;
      byCond[r.prompt_condition as string] = (byCond[r.prompt_condition as string] ?? 0) + 1;
      const t = classifyTransition(r.h1_label, r.proposed_label, r.final_label);
      if (t.category) cat[t.category]++;
      pairsH1A.push([r.h1_label, r.proposed_label as string]);
      pairsH2A.push([r.final_label as string, r.proposed_label as string]);
    }
    perUser.set(r.user_id, u);
  }
  return {
    schema: "mnotation.phase2.dashboard.v1",
    phase2_open: open,
    demo_mode: settings.llm_provider === "mock" || env.LLM_FORCE_MOCK === "true",
    participants: perUser.size,
    h1_total: rows.length,
    h2_total: rows.filter((r) => r.decision_id).length,
    h2_missing: rows.filter((r) => !r.decision_id).length,
    h1_independence_counts: independence,
    h1_independence_note: "after_first_ai_exposure = H1 submitted after the participant had already seen AI output on other units (unit-level but not session-wide independence); unverified_legacy = project predates provenance tracking.",
    interaction_counts: byInteraction,
    prompt_condition_counts: byCond,
    transition_counts: cat,
    h1_vs_ai: cohensKappa(pairsH1A),
    h2_vs_ai: cohensKappa(pairsH2A),
    kappa_note: "Human–AI agreement; not human inter-rater reliability.",
    per_participant: [...perUser.values()]
  };
}
