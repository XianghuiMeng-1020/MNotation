/**
 * ED-AL selection + re-annotation routes.
 *
 *   manager:      POST /al/run, POST /al/run-step, GET /al/status, GET /al/scores, POST /al/publish (alias /al/ensure-assignments), GET /al/results
 *   participant:  GET /reannotation/units, POST /reannotation/submit
 *
 * Re-annotation labels live in their own table and never modify H1 / A / H2.
 * Participants never see AI output here: the ED-AL scoring uses model samples only to RANK units.
 */
import type { Context, Hono } from "hono";
import type { Env } from "./types";
import { getUser } from "./auth";
import { getActiveScheme } from "./db";
import { json, nowIso, parseJsonSafe, uid } from "./utils";
import { LlmError, callerMustUseMock, runProposal } from "./llm";
import { getDocumentContext, llmDocumentText } from "./documentContext";
import { parseEdAlParams, seededShuffle, selectEdAl, shannonEntropy, type EdAlParams, type Scored } from "./edal";
import type { Phase2Deps } from "./phase2";

type RunState = {
  method: "ed_al_v1";
  params: EdAlParams;
  provider: "mock" | "live";
  candidate_ids: string[];
  scored: Scored[];
  idx: number;
  warnings: string[];
  failed_samples: number;
  total_samples: number;
};

const MOCK_BATCH = 500;
const LIVE_BATCH = 4;
const MAX_NOTE = 1000;

export function registerReannotationRoutes(app: Hono<{ Bindings: Env }>, deps: Pick<Phase2Deps, "getMemberRole" | "appendAudit">) {
  const roleOf = (c: Context<{ Bindings: Env }>, projectId: string) => deps.getMemberRole(c.env, projectId, getUser(c).userId);
  const isManager = (r: string | null) => r === "owner" || r === "admin";
  const canCode = (r: string | null) => r === "owner" || r === "admin" || r === "coder";
  const forbid = (c: Context<{ Bindings: Env }>) => json(c, { error: "forbidden_role", message: "Only owners and admins can run or inspect ED-AL selection." }, 403);

  async function cfg(env: Env, projectId: string, key: string) {
    return (await env.DB.prepare("SELECT value FROM config WHERE project_id=? AND key=?").bind(projectId, key).first<{ value: string }>())?.value ?? null;
  }
  async function setCfg(env: Env, projectId: string, key: string, value: string) {
    await env.DB.prepare("INSERT INTO config(project_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(project_id,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").bind(projectId, key, value, nowIso()).run();
  }
  async function labelsOf(env: Env, projectId: string): Promise<string[]> {
    const sc = await getActiveScheme(env, projectId);
    return (sc.labels ?? []).map((x: any) => String(x.code));
  }
  async function providerMode(env: Env, projectId: string, userId: string): Promise<"mock" | "live"> {
    const s = parseJsonSafe<any>(await cfg(env, projectId, "phase2_settings"), {});
    const demo = (await env.DB.prepare("SELECT demo FROM users WHERE user_id=?").bind(userId).first<{ demo: number }>())?.demo === 1;
    return callerMustUseMock(env, { projectProvider: s.llm_provider === "mock" ? "mock" : "live", demo }) ? "mock" : "live";
  }

  /** Score up to one batch of candidates; when all are scored, run the selection and persist. */
  async function advance(c: Context<{ Bindings: Env }>, projectId: string, runId: string, st: RunState): Promise<{ done: boolean }> {
    const labels = await labelsOf(c.env, projectId);
    const prompt = (await c.env.DB.prepare("SELECT prompt_text FROM prompts WHERE project_id=? AND prompt_key='prompt2'").bind(projectId).first<any>())?.prompt_text ?? "";
    const docScope = (parseJsonSafe<any>(await cfg(c.env, projectId, "phase2_settings"), {}).llm_context_scope ?? "document") === "document";
    const batch = st.provider === "mock" ? MOCK_BATCH : LIVE_BATCH;
    const end = Math.min(st.idx + batch, st.candidate_ids.length);
    for (const itemId of st.candidate_ids.slice(st.idx, end)) {
      const row = await c.env.DB.prepare("SELECT content_text FROM data_items WHERE project_id=? AND item_id=?").bind(projectId, itemId).first<any>();
      if (!row) { st.warnings.push(`unit ${itemId} disappeared and was skipped`); continue; }
      // same context rule as Phase 2 proposals (phase2_settings.llm_context_scope)
      const dctx = docScope ? await getDocumentContext(c.env, projectId, itemId) : null;
      const documentContext = dctx ? llmDocumentText(dctx) || undefined : undefined;
      const sampled: string[] = [];
      let failed = 0;
      for (let i = 0; i < st.params.sampleN; i++) {
        st.total_samples++;
        try {
          const out = await runProposal(c.env, { text: row.content_text, labels, prompt, mode: "prompt2", mock: st.provider === "mock", temperature: st.params.temperature, sampleKey: `${st.params.seed}|${i}`, documentContext });
          if (out.valid && out.label) sampled.push(out.label); else failed++;
        } catch (e) {
          failed++;
          if (e instanceof LlmError && !st.warnings.includes(e.code)) st.warnings.push(e.code);
          if (e instanceof LlmError && (e.code === "no_llm_provider" || e.code === "llm_auth_error")) throw e; // configuration problem: stop, do not fabricate scores
        }
      }
      st.failed_samples += failed;
      st.scored.push({ item_id: itemId, text: row.content_text, sampled, failed_samples: failed, entropy: Number(shannonEntropy(sampled, labels.length).toFixed(6)) });
    }
    st.idx = end;
    if (st.idx < st.candidate_ids.length) return { done: false };
    const sel = selectEdAl(st.scored, st.params);
    const stmts = sel.map((s) => c.env.DB.prepare(
      "INSERT INTO al_selections(run_id,project_id,item_id,entropy,sampled_labels_json,entropy_rank,in_top_h,selected,selection_rank) VALUES(?,?,?,?,?,?,?,?,?)"
    ).bind(runId, projectId, s.item_id, s.entropy, JSON.stringify(s.sampled), s.entropy_rank, s.in_top_h ? 1 : 0, s.selected ? 1 : 0, s.selection_rank));
    const now = nowIso();
    for (const s of sel) stmts.push(c.env.DB.prepare("INSERT INTO al_scores(project_id,item_id,score,reason,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(project_id,item_id) DO UPDATE SET score=excluded.score, reason=excluded.reason, updated_at=excluded.updated_at")
      .bind(projectId, s.item_id, s.entropy, JSON.stringify({ method: "ed_al_v1", run_id: runId, selected: s.selected, selection_rank: s.selection_rank }), now));
    stmts.push(c.env.DB.prepare("UPDATE al_runs SET status='done', detail_json=? WHERE run_id=? AND project_id=?").bind(JSON.stringify({ ...st, scored: st.scored.map(({ text, ...rest }) => rest) }), runId, projectId));
    await c.env.DB.batch(stmts);
    return { done: true };
  }

  async function step(c: Context<{ Bindings: Env }>, projectId: string, runId: string) {
    const row = await c.env.DB.prepare("SELECT status, detail_json FROM al_runs WHERE run_id=? AND project_id=?").bind(runId, projectId).first<any>();
    if (!row) return json(c, { error: "run_not_found" }, 404);
    if (row.status !== "running") return json(c, { run_id: runId, status: row.status });
    const st = parseJsonSafe<RunState | null>(row.detail_json, null);
    if (!st || st.method !== "ed_al_v1") return json(c, { error: "run_state_invalid", message: "This run has no resumable ED-AL state (it predates ED-AL support)." }, 409);
    try {
      const r = await advance(c, projectId, runId, st);
      if (!r.done) await c.env.DB.prepare("UPDATE al_runs SET detail_json=? WHERE run_id=? AND project_id=?").bind(JSON.stringify(st), runId, projectId).run();
      return json(c, { run_id: runId, status: r.done ? "done" : "running", progress: { scored: st.idx, total: st.candidate_ids.length }, warnings: st.warnings });
    } catch (e) {
      const code = e instanceof LlmError ? e.code : "al_step_failed";
      const message = e instanceof LlmError ? e.message : "ED-AL scoring failed unexpectedly.";
      await c.env.DB.prepare("UPDATE al_runs SET status='failed', detail_json=? WHERE run_id=? AND project_id=?").bind(JSON.stringify({ ...st, error: code, scored: st.scored.map(({ text, ...rest }) => rest) }), runId, projectId).run();
      if (!(e instanceof LlmError)) console.error("al step failed", e);
      return json(c, { error: code, message, run_id: runId, status: "failed" }, e instanceof LlmError ? e.httpStatus : 500);
    }
  }

  app.post("/api/projects/:id/al/run", async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return forbid(c);
    const body = (await c.req.json<any>().catch(() => null)) ?? {};
    const parsed = parseEdAlParams(body, () => crypto.getRandomValues(new Uint32Array(1))[0] % 100000);
    if (!parsed.ok) return json(c, { error: "invalid_parameter", field: parsed.field, message: parsed.message }, 400);
    const labels = await labelsOf(c.env, projectId);
    if (labels.length < 2) return json(c, { error: "no_codebook", message: "ED-AL needs a codebook with at least two codes." }, 409);
    const items = ((await c.env.DB.prepare("SELECT item_id FROM data_items WHERE project_id=? ORDER BY ordering, item_id").bind(projectId).all<any>()).results ?? []).map((r: any) => r.item_id as string);
    if (items.length < 2) return json(c, { error: "too_few_units", message: "Import at least two text units before running ED-AL." }, 409);
    const running = await c.env.DB.prepare("SELECT run_id FROM al_runs WHERE project_id=? AND status='running' LIMIT 1").bind(projectId).first<any>();
    if (running) return json(c, { error: "run_in_progress", message: "An ED-AL run is already in progress. Finish it with /al/run-step or wait.", run_id: running.run_id }, 409);
    const params = parsed.params;
    const candidates = seededShuffle(items, params.seed).slice(0, Math.min(params.candidateK, items.length));
    const effective: EdAlParams = { ...params, topH: Math.min(params.topH, candidates.length), activeM: Math.min(params.activeM, Math.min(params.topH, candidates.length)) };
    const st: RunState = { method: "ed_al_v1", params: effective, provider: await providerMode(c.env, projectId, getUser(c).userId), candidate_ids: candidates, scored: [], idx: 0, warnings: [], failed_samples: 0, total_samples: 0 };
    const runId = uid("al_");
    await c.env.DB.prepare("INSERT INTO al_runs(run_id,project_id,created_at,status,detail_json) VALUES(?,?,?,?,?)").bind(runId, projectId, nowIso(), "running", JSON.stringify(st)).run();
    await deps.appendAudit(c.env, projectId, getUser(c).userId, "al.run", "al_run", runId, { ...effective, provider: st.provider });
    // Demonstration mode scores everything immediately; live mode returns after the first batch and the client calls run-step until done.
    return step(c, projectId, runId).then(async (res) => {
      const j: any = await res.clone().json();
      return json(c, { ...j, run_id: runId, params: effective, provider: st.provider, demo_mode: st.provider === "mock" }, res.status);
    });
  });

  app.post("/api/projects/:id/al/run-step", async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return forbid(c);
    const body = (await c.req.json<any>().catch(() => null)) ?? {};
    if (typeof body.run_id !== "string" || !body.run_id) return json(c, { error: "missing_field", field: "run_id" }, 400);
    return step(c, projectId, body.run_id);
  });

  app.get("/api/projects/:id/al/status", async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return forbid(c);
    const row = await c.env.DB.prepare("SELECT run_id,status,created_at,detail_json FROM al_runs WHERE run_id=? AND project_id=?").bind(c.req.query("run_id"), projectId).first<any>();
    if (!row) return json(c, { error: "run_not_found", status: "unknown" }, 404);
    const st = parseJsonSafe<any>(row.detail_json, {});
    const selected = row.status === "done" ? Number((await c.env.DB.prepare("SELECT COUNT(*) n FROM al_selections WHERE run_id=? AND selected=1").bind(row.run_id).first<any>())?.n ?? 0) : 0;
    return json(c, { run_id: row.run_id, status: row.status, created_at: row.created_at, params: st.params ?? null, provider: st.provider ?? null, demo_mode: st.provider === "mock",
      progress: { scored: st.idx ?? (st.scored?.length ?? 0), total: st.candidate_ids?.length ?? 0 }, selected, warnings: st.warnings ?? [], failed_samples: st.failed_samples ?? 0, total_samples: st.total_samples ?? 0, error: st.error ?? null });
  });

  app.get("/api/projects/:id/al/scores", async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return forbid(c);
    const runId = c.req.query("run_id") ?? (await c.env.DB.prepare("SELECT run_id FROM al_runs WHERE project_id=? AND status='done' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(projectId).first<any>())?.run_id;
    if (!runId) return json(c, { run_id: null, scores: [] });
    const rows = await c.env.DB.prepare(
      "SELECT s.item_id, s.entropy, s.entropy_rank, s.in_top_h, s.selected, s.selection_rank, s.sampled_labels_json, di.content_text AS text FROM al_selections s LEFT JOIN data_items di ON di.project_id=s.project_id AND di.item_id=s.item_id WHERE s.project_id=? AND s.run_id=? ORDER BY s.entropy_rank"
    ).bind(projectId, runId).all<any>();
    return json(c, { run_id: runId, scores: (rows.results ?? []).map((r: any) => ({ ...r, sampled_labels: parseJsonSafe(r.sampled_labels_json, []), sampled_labels_json: undefined, in_top_h: !!r.in_top_h, selected: !!r.selected })) });
  });

  const publish = async (c: Context<{ Bindings: Env }>) => {
    const projectId = c.req.param("id") as string;
    if (!isManager(await roleOf(c, projectId))) return forbid(c);
    const body = (await c.req.json<any>().catch(() => null)) ?? {};
    const runId = typeof body.run_id === "string" && body.run_id ? body.run_id : (await c.env.DB.prepare("SELECT run_id FROM al_runs WHERE project_id=? AND status='done' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(projectId).first<any>())?.run_id;
    if (!runId) return json(c, { error: "no_completed_run", message: "Run ED-AL first." }, 409);
    const n = Number((await c.env.DB.prepare("SELECT COUNT(*) n FROM al_selections WHERE run_id=? AND project_id=? AND selected=1").bind(runId, projectId).first<any>())?.n ?? 0);
    if (n === 0) return json(c, { error: "run_has_no_selection", message: "That run did not select any units." }, 409);
    await setCfg(c.env, projectId, "reannotation_run_id", runId);
    await deps.appendAudit(c.env, projectId, getUser(c).userId, "al.publish", "al_run", runId, { selected: n });
    return json(c, { ok: true, run_id: runId, selected: n, status: "published" });
  };
  app.post("/api/projects/:id/al/publish", publish);
  app.post("/api/projects/:id/al/ensure-assignments", publish);

  app.get("/api/projects/:id/al/results", async (c) => {
    const projectId = c.req.param("id");
    if (!isManager(await roleOf(c, projectId))) return forbid(c);
    const runId = c.req.query("run_id") ?? (await cfg(c.env, projectId, "reannotation_run_id"));
    if (!runId) return json(c, { run_id: null, units: [] });
    const rows = await c.env.DB.prepare(
      `SELECT s.item_id, s.selection_rank, s.entropy, di.content_text AS text,
              (SELECT COUNT(*) FROM reannotations r WHERE r.run_id=s.run_id AND r.item_id=s.item_id) AS n_reannotations,
              (SELECT json_group_object(label, n) FROM (SELECT label, COUNT(*) n FROM reannotations r WHERE r.run_id=s.run_id AND r.item_id=s.item_id GROUP BY label)) AS label_counts
       FROM al_selections s LEFT JOIN data_items di ON di.project_id=s.project_id AND di.item_id=s.item_id
       WHERE s.project_id=? AND s.run_id=? AND s.selected=1 ORDER BY s.selection_rank`
    ).bind(projectId, runId).all<any>();
    return json(c, { run_id: runId, units: (rows.results ?? []).map((r: any) => ({ ...r, label_counts: parseJsonSafe(r.label_counts, {}) })) });
  });

  // ---------- participants ----------
  app.get("/api/projects/:id/reannotation/units", async (c) => {
    const projectId = c.req.param("id");
    const user = getUser(c);
    if (!canCode(await roleOf(c, projectId))) return json(c, { error: "forbidden_role" }, 403);
    const runId = await cfg(c.env, projectId, "reannotation_run_id");
    if (!runId) return json(c, { error: "reannotation_not_open", message: "No re-annotation round has been published for this project yet." }, 403);
    const rows = await c.env.DB.prepare(
      `SELECT s.item_id, s.selection_rank, di.content_text AS text, di.parent_doc_id AS doc_id, di.chunk_index,
              r.label AS my_label,
              EXISTS(SELECT 1 FROM manual_labels ml WHERE ml.project_id=s.project_id AND ml.user_id=? AND ml.item_id=s.item_id AND ml.phase='normal') AS has_h1,
              EXISTS(SELECT 1 FROM h2_decisions d WHERE d.project_id=s.project_id AND d.user_id=? AND d.item_id=s.item_id) AS has_h2
       FROM al_selections s JOIN data_items di ON di.project_id=s.project_id AND di.item_id=s.item_id
       LEFT JOIN reannotations r ON r.run_id=s.run_id AND r.user_id=? AND r.item_id=s.item_id
       WHERE s.project_id=? AND s.run_id=? AND s.selected=1 ORDER BY s.selection_rank`
    ).bind(user.userId, user.userId, user.userId, projectId, runId).all<any>();
    const units = (rows.results ?? []).map((r: any) => ({
      item_id: r.item_id, rank: r.selection_rank, text: r.text, my_label: r.my_label ?? null,
      doc_id: r.doc_id ?? null, unit_index: r.doc_id ? r.chunk_index : null,
      kind: r.has_h1 ? "revisit" : "first_annotation",
      // a unit this participant already coded can be re-annotated only after their review of it is finished
      available: !r.has_h1 || !!r.has_h2,
      blocked_reason: r.has_h1 && !r.has_h2 ? "finish_review_first" : null
    }));
    return json(c, { run_id: runId, units, pending: units.filter((u) => !u.my_label && u.available).length });
  });

  app.post("/api/projects/:id/reannotation/submit", async (c) => {
    const projectId = c.req.param("id");
    const user = getUser(c);
    if (!canCode(await roleOf(c, projectId))) return json(c, { error: "forbidden_role" }, 403);
    const runId = await cfg(c.env, projectId, "reannotation_run_id");
    if (!runId) return json(c, { error: "reannotation_not_open", message: "No re-annotation round has been published for this project yet." }, 403);
    const b = (await c.req.json<any>().catch(() => null)) ?? {};
    for (const f of ["item_id", "label"]) if (typeof b[f] !== "string" || !b[f]) return json(c, { error: "missing_field", field: f }, 400);
    if (b.run_id !== undefined && b.run_id !== runId) return json(c, { error: "stale_run", message: "A newer re-annotation round was published. Reload the list." }, 409);
    const sel = await c.env.DB.prepare("SELECT 1 x FROM al_selections WHERE run_id=? AND project_id=? AND item_id=? AND selected=1").bind(runId, projectId, b.item_id).first<any>();
    if (!sel) return json(c, { error: "unit_not_selected", message: "That unit is not part of the current re-annotation round." }, 404);
    const labels = new Set(await labelsOf(c.env, projectId));
    if (!labels.has(b.label)) return json(c, { error: "invalid_label", field: "label", message: `"${b.label}" is not in the codebook (${[...labels].join(", ")}).` }, 400);
    let active: number | null = null;
    if (b.active_ms !== undefined && b.active_ms !== null) {
      if (typeof b.active_ms !== "number" || !Number.isFinite(b.active_ms) || b.active_ms < 0 || b.active_ms > 3_600_000) return json(c, { error: "invalid_field", field: "active_ms" }, 400);
      active = Math.round(b.active_ms);
    }
    const note = typeof b.note === "string" && b.note.trim() ? b.note.trim() : null;
    if (note && note.length > MAX_NOTE) return json(c, { error: "text_too_long", field: "note" }, 400);
    const crid = typeof b.client_request_id === "string" && b.client_request_id.length <= 100 ? b.client_request_id : null;
    const [h1, h2] = await Promise.all([
      c.env.DB.prepare("SELECT label FROM manual_labels WHERE project_id=? AND user_id=? AND item_id=? AND phase='normal'").bind(projectId, user.userId, b.item_id).first<any>(),
      c.env.DB.prepare("SELECT final_label FROM h2_decisions WHERE project_id=? AND user_id=? AND item_id=?").bind(projectId, user.userId, b.item_id).first<any>()
    ]);
    if (h1 && !h2) return json(c, { error: "finish_review_first", message: "You already coded this unit in Phase 1. Finish its AI-assisted review (Phase 2) before re-annotating it." }, 409);
    const version = (await getActiveScheme(c.env, projectId)).version ?? 1;
    const id = uid("rean_");
    try {
      await c.env.DB.prepare(
        "INSERT INTO reannotations(reannotation_id,project_id,run_id,user_id,item_id,label,kind,prior_h1_label,prior_h2_label,codebook_version,note,active_ms,client_request_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(id, projectId, runId, user.userId, b.item_id, b.label, h1 ? "revisit" : "first_annotation", h1?.label ?? null, h2?.final_label ?? null, version, note, active, crid, nowIso()).run();
    } catch {
      const ex = await c.env.DB.prepare("SELECT * FROM reannotations WHERE project_id=? AND run_id=? AND user_id=? AND item_id=?").bind(projectId, runId, user.userId, b.item_id).first<any>();
      if (ex) {
        if (crid && ex.client_request_id === crid) {
          if (ex.label !== b.label) return json(c, { error: "idempotency_conflict", message: "This request id was already used with a different label. Nothing was changed." }, 409);
          return json(c, { ok: true, idempotent: true, reannotation_id: ex.reannotation_id });
        }
        return json(c, { error: "already_reannotated", message: "You have already re-annotated this unit in this round; it cannot be changed." }, 409);
      }
      return json(c, { error: "database_write_failed", message: "Saving failed; nothing was recorded. Please retry." }, 500);
    }
    return json(c, { ok: true, idempotent: false, reannotation_id: id, kind: h1 ? "revisit" : "first_annotation" });
  });
}
