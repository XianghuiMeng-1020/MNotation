import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types";
import { requireAuth, getUser, crossSiteRefusal, createSessionCookieValue, hashPassword, verifyPassword, passwordIterations, PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH } from "./auth";
import { json, nowIso, parseJsonSafe, uid } from "./utils";
import { createProject, getActiveScheme, assertProjectMember } from "./db";
import { chunkData } from "./chunker";
import { getDocumentContext } from "./documentContext";
import { parseImport, base64ToBytes, bytesToBase64, sanitizeFilename, MAX_UPLOAD_BYTES, type ImportIssue } from "./importer";
import { pingLlm, suggestCodebookFromSamples, userIsDemo } from "./llm";
import { activationWouldMatch, consumeActivation, issueActivation, timingSafeEqual } from "./activation";
import { registerReannotationRoutes } from "./reannotation";
import { registerPhase2Routes, isPhase2Open } from "./phase2";
import { agreementHints, buildIrrSummary } from "./irr";
import {
  createNotification,
  maybeNotifyLowIrr,
  notifyConflictDetected,
  notifyMemberJoined,
  notifyNewMessage,
  notifyCodingSchemeUpdated
} from "./notifications";
import { StatsHub } from "./statsHub";
import { QwenRateLimiter } from "./qwenRateLimiter";
import { AlRunner } from "./alRunner";
import { ChatHub } from "./chatHub";
import { normalizeExportRow, csvCell } from "./exportUtils";
import { backupAllD1TablesToR2 } from "./d1Backup";
import { buildRefiQdaXml, runSurveyImport } from "./surveyImport";

const DEFAULT_ALLOWED_ORIGINS = ["https://mnotation.pages.dev", "http://localhost:5173"];

function getAllowedOrigins(env: Env): Set<string> {
  const raw = env.ALLOWED_ORIGINS ?? DEFAULT_ALLOWED_ORIGINS.join(",");
  return new Set(
    raw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
  );
}

function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}

/**
 * The column that identifies records in the uploaded file, so exports can be joined back to it: the configured id column,
 * otherwise a column named "id" (any case) whose values are all present and distinct. Null when there is none.
 */
function sourceIdColumn(columns: string[], rows: Array<Record<string, string>>, configured?: string): string | null {
  if (configured && columns.includes(configured)) return configured;
  const col = columns.find((c) => c.trim().toLowerCase() === "id");
  if (!col || rows.length === 0) return null;
  const values = rows.map((r) => String(r[col] ?? "").trim());
  return values.every((v) => v !== "") && new Set(values).size === values.length ? col : null;
}

async function readJsonBody<T>(c: any): Promise<T | null> {
  try {
    return (await c.req.json()) as T;
  } catch {
    return null;
  }
}

function requireFields(body: Record<string, unknown>, fields: string[]): string | null {
  for (const f of fields) {
    const value = body[f];
    if (value === undefined || value === null || value === "") return f;
  }
  return null;
}

function validateLabelingSubmission(input: {
  label: string;
  allowedLabels: Set<string>;
  itemExists: boolean;
  assignmentStatus: string | null;
}): { error: string; status: number } | null {
  if (!input.allowedLabels.has(String(input.label))) return { error: "invalid_label", status: 400 };
  if (!input.itemExists) return { error: "item_not_found", status: 404 };
  if (!input.assignmentStatus) return { error: "assignment_not_found", status: 400 };
  if (input.assignmentStatus !== "todo") return { error: "assignment_not_todo", status: 409 };
  return null;
}

function computePagingFromRows(
  cursor: number,
  limit: number,
  rowsList: Array<Array<{ rowid?: number }>>
): { nextCursor: number; hasMore: boolean } {
  const allRowIds = rowsList.flatMap((rows) => rows.map((r) => Number(r.rowid ?? 0)));
  const nextCursor = Math.max(cursor, ...allRowIds);
  const hasMore = rowsList.some((rows) => rows.length === limit);
  return { nextCursor, hasMore };
}

const app = new Hono<{ Bindings: Env }>();
app.use("*", cors({
  origin: (origin, c) => {
    if (!origin) return null;
    const allowed = getAllowedOrigins(c.env);
    return allowed.has(origin) ? origin : null;
  },
  credentials: true,
  allowHeaders: ["Content-Type", "Authorization", "X-User-Email"],
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
}));

app.use("*", async (c, next) => {
  const refusal = crossSiteRefusal({ method: c.req.method, url: c.req.url, origin: c.req.header("origin"), host: c.req.header("host"), contentType: c.req.header("content-type") }, getAllowedOrigins(c.env));
  if (refusal) return json(c, { error: refusal.error, message: refusal.status === 415 ? "Send the request body as JSON (Content-Type: application/json)." : "Requests from this site are not accepted." }, refusal.status);
  await next();
});

app.onError((err, c) => {
  console.error("API error:", err);
  return json(c, { error: "internal_error" }, 500);
});

async function memberGuard(c: any, projectId: string) {
  const user = getUser(c);
  const member = await assertProjectMember(c.env, projectId, user.userId);
  if (!member) return json(c, { error: "forbidden" }, 403);
  return null;
}

async function getMemberRole(env: Env, projectId: string, userId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
    .bind(projectId, userId).first<{ role: string }>();
  return row?.role ?? null;
}

function roleCanLabel(role: string | null): boolean {
  if (!role) return false;
  return role === "owner" || role === "admin" || role === "coder";
}

function roleCanResolveConflicts(role: string | null): boolean {
  if (!role) return false;
  return role === "owner" || role === "admin" || role === "reviewer";
}

async function appendAudit(
  env: Env,
  projectId: string,
  userId: string,
  action: string,
  resourceType?: string,
  resourceId?: string,
  detail?: Record<string, unknown>
) {
  await env.DB.prepare(
    "INSERT INTO audit_log(audit_id,project_id,user_id,action,resource_type,resource_id,detail_json,created_at) VALUES(?,?,?,?,?,?,?,?)"
  ).bind(uid("aud_"), projectId, userId, action, resourceType ?? null, resourceId ?? null, detail ? JSON.stringify(detail) : null, nowIso()).run();
}

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 300;

/** One atomic statement: a user's first requests arrive in parallel, and a separate SELECT-then-INSERT raced on the primary key. */
async function checkApiRateLimit(env: Env, bucketKey: string): Promise<boolean> {
  const now = Date.now();
  const row = await env.DB.prepare(
    "INSERT INTO api_rate_buckets(bucket_key,count,window_start_ms) VALUES(?,1,?) ON CONFLICT(bucket_key) DO UPDATE SET count=CASE WHEN ?-window_start_ms>? THEN 1 ELSE count+1 END, window_start_ms=CASE WHEN ?-window_start_ms>? THEN ? ELSE window_start_ms END RETURNING count"
  ).bind(bucketKey, now, now, RATE_WINDOW_MS, now, RATE_WINDOW_MS, now).first<{ count: number }>();
  return (row?.count ?? 1) <= RATE_MAX;
}

async function fireProjectWebhooks(env: Env, projectId: string, event: string, payload: Record<string, unknown>) {
  const rows = await env.DB.prepare("SELECT * FROM project_webhooks WHERE project_id=? AND enabled=1").bind(projectId).all<any>();
  const body = JSON.stringify({ event, project_id: projectId, ...payload, at: nowIso() });
  const tasks = (rows.results ?? []).map(async (wh: any) => {
    const events = parseJsonSafe<string[]>(wh.events_json, []);
    if (events.length > 0 && !events.includes(event) && !events.includes("*")) return;
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json", "X-Mnotation-Event": event };
      if (wh.secret) headers["X-Mnotation-Signature"] = wh.secret;
      await fetch(wh.url, { method: "POST", headers, body });
    } catch (e) {
      console.error("webhook failed", wh.webhook_id, e);
    }
  });
  await Promise.allSettled(tasks);
}

const CUSTOM_PROMPT_MAX = 5;

async function consumeCustomPromptQuota(env: Env, projectId: string, itemId: string): Promise<number | null> {
  const row = await env.DB.prepare(
    `INSERT INTO llm_run_counts(project_id,item_id,run_count,updated_at)
     VALUES(?,?,1,?)
     ON CONFLICT(project_id,item_id) DO UPDATE SET
       run_count = llm_run_counts.run_count + 1,
       updated_at = excluded.updated_at
     WHERE llm_run_counts.run_count < ?
     RETURNING run_count`
  ).bind(projectId, itemId, nowIso(), CUSTOM_PROMPT_MAX).first<{ run_count: number }>();
  return row?.run_count ?? null;
}

async function getCustomPromptCount(env: Env, projectId: string, itemId: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT run_count FROM llm_run_counts WHERE project_id=? AND item_id=?"
  ).bind(projectId, itemId).first<{ run_count: number }>();
  return Number(row?.run_count ?? 0);
}

app.get("/api/health", (c) => json(c, { status: "ok", time: nowIso(), commit: c.env.GIT_SHA ?? null }));

/** Cookie scope attributes. Over https (production: the web app and API live on different origins) the cookie must be
 *  `SameSite=None; Secure`. Over plain http (local development / reviewer quick-start) browsers such as Safari/WebKit
 *  silently drop `Secure` cookies, which made login appear to work but every later request fail with "unauthorized";
 *  there the same-origin `Lax` form is used instead. */
function cookieSite(url: string): string {
  return new URL(url).protocol === "https:" ? "SameSite=None; Secure" : "SameSite=Lax";
}

const LOGIN_FAIL_WINDOW_MS = 15 * 60_000;
const LOGIN_FAIL_MAX = 10;

async function recentLoginFailures(env: Env, key: string): Promise<number> {
  const row = await env.DB.prepare("SELECT count, window_start_ms FROM api_rate_buckets WHERE bucket_key=?").bind(key).first<{ count: number; window_start_ms: number }>();
  return row && Date.now() - row.window_start_ms <= LOGIN_FAIL_WINDOW_MS ? row.count : 0;
}

async function recordLoginFailure(env: Env, key: string) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO api_rate_buckets(bucket_key,count,window_start_ms) VALUES(?,1,?) ON CONFLICT(bucket_key) DO UPDATE SET count=CASE WHEN ?-window_start_ms>? THEN 1 ELSE count+1 END, window_start_ms=CASE WHEN ?-window_start_ms>? THEN ? ELSE window_start_ms END"
  ).bind(key, now, now, LOGIN_FAIL_WINDOW_MS, now, LOGIN_FAIL_WINDOW_MS, now).run();
}

type AccountRow = { user_id: string; email: string; password_hash: string | null; password_set_at: string | null; demo: number };

function sessionResponse(cookieVal: string, secureCookie: string, body: unknown) {
  const headers = new Headers();
  headers.set("Set-Cookie", `mnotation_user=${cookieVal}; Path=/; HttpOnly; ${secureCookie}; Max-Age=604800`);
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status: 200, headers });
}

/**
 * E-mail + password sign-in.
 * An account that already has a password needs that password.
 * An account that does not (an invitation, or any account created before activation existed) needs a single-use
 * activation code bound to that account. Knowing the e-mail address is not enough, and no account row is created
 * by a failed attempt. The reviewer-demonstration switch is the only exception, and only for an e-mail that has
 * no account row at all; that account is marked demo and cannot call a paid model.
 */
app.post("/api/auth/login", async (c) => {
  if (!c.env.AUTH_COOKIE_SECRET) return json(c, { error: "auth_unavailable" }, 503);
  const body = await readJsonBody<{ email?: string; name?: string; password?: unknown; activation_token?: unknown }>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  if (!body.email) return json(c, { error: "email required" }, 400);
  const email = body.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(c, { error: "invalid_email", message: "Enter a valid e-mail address." }, 400);
  const password = typeof body.password === "string" ? body.password : "";
  if (!password) return json(c, { error: "password_required", message: "Enter your password." }, 400);
  if (password.length > PASSWORD_MAX_LENGTH) return json(c, { error: "password_too_long", message: `Passwords are limited to ${PASSWORD_MAX_LENGTH} characters.` }, 400);
  const token = typeof body.activation_token === "string" ? body.activation_token.trim() : "";
  const failKey = `loginfail:${email}`;
  if ((await recentLoginFailures(c.env, failKey)) >= LOGIN_FAIL_MAX) {
    return json(c, { error: "too_many_attempts", message: "Too many failed sign-in attempts for this e-mail. Try again in 15 minutes." }, 429);
  }
  const invalid = async () => {
    await recordLoginFailure(c.env, failKey);
    return json(c, { error: "invalid_credentials", message: "E-mail or password is incorrect." }, 401);
  };
  const activationRequired = async () => {
    await recordLoginFailure(c.env, failKey);
    return json(c, { error: "activation_required", message: "An activation code is required before a password can be set for this sign-in. The code comes from the person who invited you or from the site operator." }, 401);
  };
  const displayName = body.name ?? email.split("@")[0];
  const readAccount = () => c.env.DB.prepare("SELECT user_id, email, password_hash, password_set_at, demo FROM users WHERE email=? LIMIT 1").bind(email).first<AccountRow>();
  let account = await readAccount();
  let passwordSet = false;

  if (account?.password_hash) {
    if (!(await verifyPassword(password, account.password_hash))) return invalid();
  } else if (c.env.REVIEWER_DEMO === "true" && !account && !token) {
    if (password.length < PASSWORD_MIN_LENGTH) return json(c, { error: "password_too_short", message: `Choose a password of at least ${PASSWORD_MIN_LENGTH} characters.` }, 400);
    const userId = email;
    await c.env.DB.prepare("INSERT INTO users(user_id, email, display_name, created_at, last_active_at, demo) VALUES(?,?,?,?,?,1) ON CONFLICT(user_id) DO NOTHING")
      .bind(userId, email, displayName, nowIso(), nowIso()).run();
    const claimed = await c.env.DB.prepare("UPDATE users SET password_hash=?, password_set_at=? WHERE user_id=? AND password_hash IS NULL")
      .bind(await hashPassword(password, passwordIterations(c.env)), nowIso(), userId).run();
    passwordSet = (claimed.meta?.changes ?? 0) > 0;
    account = await readAccount();
    if (!account?.password_hash) return json(c, { error: "internal_error" }, 500);
    if (!passwordSet && !(await verifyPassword(password, account.password_hash))) return invalid();
  } else {
    if (password.length < PASSWORD_MIN_LENGTH) {
      if (await activationWouldMatch(c.env, email, token, "activate")) {
        return json(c, { error: "password_too_short", message: `Choose a password of at least ${PASSWORD_MIN_LENGTH} characters.` }, 400);
      }
      return activationRequired();
    }
    const consumed = await consumeActivation(c.env, email, token, "activate");
    if (!consumed.ok) return activationRequired();
    const claimed = await c.env.DB.prepare("UPDATE users SET password_hash=?, password_set_at=? WHERE user_id=? AND email=? AND password_hash IS NULL")
      .bind(await hashPassword(password, passwordIterations(c.env)), nowIso(), consumed.user_id, email).run();
    account = await c.env.DB.prepare("SELECT user_id, email, password_hash, password_set_at, demo FROM users WHERE user_id=?").bind(consumed.user_id).first<AccountRow>();
    if ((claimed.meta?.changes ?? 0) !== 1) {
      if (!account?.password_hash || !(await verifyPassword(password, account.password_hash))) {
        return json(c, { error: "already_activated", message: "This account already has a password. Sign in with it, or ask the operator for a password-reset code." }, 409);
      }
    } else {
      passwordSet = true;
    }
    if (!account?.password_hash) return json(c, { error: "internal_error" }, 500);
  }

  await c.env.DB.prepare("DELETE FROM api_rate_buckets WHERE bucket_key=?").bind(failKey).run();
  await c.env.DB.prepare("UPDATE users SET display_name=CASE WHEN COALESCE(display_name,'')='' THEN ? ELSE display_name END, last_active_at=? WHERE user_id=?")
    .bind(displayName, nowIso(), account.user_id).run();
  const cookieVal = await createSessionCookieValue({ email, name: displayName, userId: account.user_id, pv: account.password_set_at! }, c.env);
  return sessionResponse(cookieVal, cookieSite(c.req.url), { ok: true, user: { userId: account.user_id, email, displayName }, password_set: passwordSet });
});

/** Replace the password of an account that already has one. The code is single-use and does not create or claim an account. */
app.post("/api/auth/password-reset", async (c) => {
  if (!c.env.AUTH_COOKIE_SECRET) return json(c, { error: "auth_unavailable" }, 503);
  const body = await readJsonBody<{ email?: string; password?: unknown; activation_token?: unknown }>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  const token = typeof body.activation_token === "string" ? body.activation_token.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(c, { error: "invalid_email", message: "Enter a valid e-mail address." }, 400);
  if (password.length > PASSWORD_MAX_LENGTH) return json(c, { error: "password_too_long", message: `Passwords are limited to ${PASSWORD_MAX_LENGTH} characters.` }, 400);
  const failKey = `loginfail:${email}`;
  if ((await recentLoginFailures(c.env, failKey)) >= LOGIN_FAIL_MAX) {
    return json(c, { error: "too_many_attempts", message: "Too many failed attempts for this e-mail. Try again in 15 minutes." }, 429);
  }
  const rejected = async () => {
    await recordLoginFailure(c.env, failKey);
    return json(c, { error: "reset_rejected", message: "The password was not changed. Check the e-mail address and the reset code." }, 401);
  };
  if (password.length < PASSWORD_MIN_LENGTH) {
    if (await activationWouldMatch(c.env, email, token, "reset")) return json(c, { error: "password_too_short", message: `Choose a password of at least ${PASSWORD_MIN_LENGTH} characters.` }, 400);
    return rejected();
  }
  const consumed = await consumeActivation(c.env, email, token, "reset");
  if (!consumed.ok) return rejected();
  const changed = await c.env.DB.prepare("UPDATE users SET password_hash=?, password_set_at=? WHERE user_id=? AND email=? AND password_hash IS NOT NULL")
    .bind(await hashPassword(password, passwordIterations(c.env)), nowIso(), consumed.user_id, email).run();
  if ((changed.meta?.changes ?? 0) !== 1) return rejected();
  await c.env.DB.prepare("DELETE FROM api_rate_buckets WHERE bucket_key=?").bind(failKey).run();
  return json(c, { ok: true });
});

/**
 * Operator-issued activation or reset code. The plaintext code is returned once; only its hash is stored.
 * Hidden (404) unless OPERATOR_TOKEN is configured. Does not return anything about the account except the address that was requested.
 */
app.post("/api/operator/activations", async (c) => {
  const expected = c.env.OPERATOR_TOKEN ?? "";
  if (!expected) return json(c, { error: "not_found" }, 404);
  const presented = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!(await timingSafeEqual(presented, expected))) return json(c, { error: "unauthorized" }, 401);
  const body = await readJsonBody<{ email?: string; purpose?: string; ttl_seconds?: number; demo?: boolean }>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(c, { error: "invalid_email" }, 400);
  const purpose = body.purpose === "reset" ? "reset" : "activate";
  let account = await c.env.DB.prepare("SELECT user_id, password_hash FROM users WHERE email=? LIMIT 1").bind(email).first<{ user_id: string; password_hash: string | null }>();
  if (purpose === "reset") {
    if (!account?.password_hash) return json(c, { error: "reset_unavailable", message: "A reset code can only be issued for an account that already has a password. Issue an activation code instead." }, 400);
  } else if (account?.password_hash) {
    return json(c, { error: "already_activated", message: "This account already has a password." }, 409);
  } else if (!account) {
    const userId = await ensureUserForEmail(c.env, email);
    account = { user_id: userId, password_hash: null };
  }
  if (body.demo === true && purpose === "activate") {
    await c.env.DB.prepare("UPDATE users SET demo=1 WHERE user_id=? AND password_hash IS NULL").bind(account.user_id).run();
  }
  const issued = await issueActivation(c.env, account.user_id, email, purpose, Number(body.ttl_seconds));
  return json(c, { email, purpose, activation_token: issued.token, activation_expires_at: issued.expires_at });
});

app.use("/api/*", requireAuth);
app.use("/api/*", async (c, next) => {
  const user = getUser(c);
  if (!(await checkApiRateLimit(c.env, `uid:${user.userId}`))) {
    return json(c, { error: "rate_limited" }, 429);
  }
  await next();
});
app.use("/api/projects/:id", async (c, next) => {
  const denied = await memberGuard(c, c.req.param("id"));
  if (denied) return denied;
  await next();
});
app.use("/api/projects/:id/*", async (c, next) => {
  const denied = await memberGuard(c, c.req.param("id"));
  if (denied) return denied;
  await next();
});

// Owner/admin-only operations (previously any project member, including coders and guests, could call these).
const MANAGER_ONLY: Array<{ pattern: RegExp; methods: string[] }> = [
  { pattern: /^\/api\/projects\/[^/]+$/, methods: ["PATCH"] },
  { pattern: /^\/api\/projects\/[^/]+\/coding-scheme$/, methods: ["POST"] },
  { pattern: /^\/api\/projects\/[^/]+\/prompts$/, methods: ["POST"] },
  { pattern: /^\/api\/projects\/[^/]+\/few-shot$/, methods: ["POST"] },
  { pattern: /^\/api\/projects\/[^/]+\/ai\/suggest-codebook$/, methods: ["POST"] },
  { pattern: /^\/api\/projects\/[^/]+\/assignments\/generate$/, methods: ["POST"] },
  { pattern: /^\/api\/projects\/[^/]+\/al\//, methods: ["POST"] },
  { pattern: /^\/api\/projects\/[^/]+\/export$/, methods: ["GET"] },
  { pattern: /^\/api\/projects\/[^/]+\/members$/, methods: ["GET"] },
  { pattern: /^\/api\/projects\/[^/]+\/survey\/all$/, methods: ["GET"] },
  { pattern: /^\/api\/projects\/[^/]+\/(?:assignments\/progress|stats\/per-member)$/, methods: ["GET"] }
];
app.use("/api/projects/:id/*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (MANAGER_ONLY.some((r) => r.pattern.test(path) && r.methods.includes(c.req.method))) {
    const role = await getMemberRole(c.env, c.req.param("id")!, getUser(c).userId);
    if (role !== "owner" && role !== "admin") {
      return json(c, { error: "forbidden_role", message: "This action is limited to the project owner and admins." }, 403);
    }
  }
  await next();
});

app.get("/api/auth/me", async (c) => json(c, { user: getUser(c) }));
app.post("/api/auth/logout", async (c) => {
  const headers = new Headers();
  headers.set("Set-Cookie", `mnotation_user=; Path=/; HttpOnly; ${cookieSite(c.req.url)}; Max-Age=0`);
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
});

registerReannotationRoutes(app, { getMemberRole, appendAudit });
registerPhase2Routes(app, { getMemberRole, consumeCustomPromptQuota, appendAudit });

/** A passwordless account (invitation, or an account that has never set a password) gets a fresh single-use code. An account that already has a password gets nothing. */
async function activationForPasswordless(env: Env, userId: string, email: string): Promise<{ activation_token: string; activation_expires_at: string } | Record<string, never>> {
  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE user_id=?").bind(userId).first<{ password_hash: string | null }>();
  if (row?.password_hash) return {};
  const issued = await issueActivation(env, userId, email, "activate");
  return { activation_token: issued.token, activation_expires_at: issued.expires_at };
}

/** Find the user row for an email (users.email is UNIQUE), creating a placeholder `email:<addr>` row if needed. */
async function ensureUserForEmail(env: Env, rawEmail: string): Promise<string> {
  const email = String(rawEmail).trim().toLowerCase();
  const existing = await env.DB.prepare("SELECT user_id FROM users WHERE email=? LIMIT 1").bind(email).first<{ user_id: string }>();
  if (existing) return existing.user_id;
  const userId = `email:${email}`;
  await env.DB.prepare("INSERT INTO users(user_id,email,display_name,created_at,last_active_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING")
    .bind(userId, email, email.split("@")[0], nowIso(), nowIso()).run();
  return userId;
}

app.post("/api/projects", async (c) => {
  const user = getUser(c);
  const body = await readJsonBody<any>(c);
  if (!body || typeof body !== "object") return json(c, { error: "invalid_json" }, 400);
  if (!String(body.name ?? "").trim()) return json(c, { error: "missing_field", field: "name", message: "Project name is required." }, 400);
  if (Array.isArray(body.coding_scheme) && body.coding_scheme.length > 0) {
    const bad = await validateCodebookChange(c.env, "", body.coding_scheme);
    if (bad) return json(c, bad, 400);
  }
  const projectId = await createProject(c.env, body, user.userId);
  const emails: string[] = Array.isArray(body.invite_emails) ? body.invite_emails : [];
  const invitations: Array<{ email: string; activation_token?: string; activation_expires_at?: string }> = [];
  for (const raw of emails.slice(0, 9)) {
    const email = String(raw).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
    const inviteeId = await ensureUserForEmail(c.env, email);
    await c.env.DB.prepare("INSERT INTO project_members(project_id,user_id,role,joined_at) VALUES(?,?,?,?) ON CONFLICT(project_id,user_id) DO NOTHING")
      .bind(projectId, inviteeId, "coder", nowIso()).run();
    invitations.push({ email, ...(await activationForPasswordless(c.env, inviteeId, email)) });
  }
  return json(c, { project_id: projectId, invitations });
});

app.get("/api/projects", async (c) => {
  const user = getUser(c);
  const rows = await c.env.DB.prepare(
    `SELECT p.*,
      (SELECT COUNT(*) FROM project_members pm2 WHERE pm2.project_id=p.project_id) AS member_count,
      (SELECT COUNT(*) FROM data_items di WHERE di.project_id=p.project_id) AS item_count
    FROM projects p
    INNER JOIN project_members m ON p.project_id=m.project_id
    WHERE m.user_id=?
    ORDER BY p.created_at DESC`
  ).bind(user.userId).all();
  return json(c, { projects: rows.results ?? [] });
});

app.get("/api/projects/:id", async (c) => {
  const projectId = c.req.param("id");
  const [project, members] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM projects WHERE project_id=?").bind(projectId).first(),
    c.env.DB.prepare(
      "SELECT pm.user_id,u.email,pm.role,pm.joined_at FROM project_members pm LEFT JOIN users u ON u.user_id=pm.user_id WHERE pm.project_id=?"
    ).bind(projectId).all()
  ]);
  return json(c, { project, members: members.results ?? [] });
});

app.patch("/api/projects/:id", async (c) => {
  const projectId = c.req.param("id");
  const denied = await memberGuard(c, projectId);
  if (denied) return denied;
  const body = await readJsonBody<any>(c);
  if (!body || typeof body !== "object") return json(c, { error: "invalid_json" }, 400);
  await c.env.DB.prepare("UPDATE projects SET name=COALESCE(?,name), description=COALESCE(?,description), settings_json=COALESCE(?,settings_json), updated_at=? WHERE project_id=?")
    .bind(body.name ?? null, body.description ?? null, body.settings_json ? JSON.stringify(body.settings_json) : null, nowIso(), projectId).run();
  if (Array.isArray(body.coding_scheme) && body.coding_scheme.length > 0) {
    const bad = await validateCodebookChange(c.env, projectId, body.coding_scheme);
    if (bad) return json(c, bad, bad.error === "codes_in_use" ? 409 : 400);
    const current = await getActiveScheme(c.env, projectId);
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE coding_schemes SET is_active=0 WHERE project_id=?").bind(projectId),
      c.env.DB.prepare("INSERT INTO coding_schemes(scheme_id,project_id,version,labels_json,created_by,change_note,is_active,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .bind(uid("scheme_"), projectId, (current.version ?? 0) + 1, JSON.stringify(body.coding_scheme), getUser(c).userId, "Updated via settings", 1, nowIso())
    ]);
  }
  return json(c, { ok: true });
});

const PROJECT_SCOPED_TABLES = [
  "h2_decisions", "bulk_accept_batches", "ai_proposals", "ai_exposures", "al_selections", "reannotations", "manual_labels", "llm_labels", "label_attempts", "assignments", "al_scores", "al_runs",
  "conflicts", "messages", "notifications", "prompts", "irr_snapshots", "config", "page_views", "span_annotations", "audit_log",
  "project_webhooks", "project_few_shot", "llm_run_counts", "survey_responses", "data_items", "datasets", "coding_schemes", "project_members"
];

app.delete("/api/projects/:id", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const project = await c.env.DB.prepare("SELECT owner_id FROM projects WHERE project_id=?").bind(projectId).first<{ owner_id: string }>();
  if (!project || project.owner_id !== user.userId) return json(c, { error: "forbidden", message: "Only the project owner can delete a project." }, 403);
  const body = await readJsonBody<any>(c);
  if (c.req.query("confirm") !== projectId && body?.confirm !== projectId) {
    return json(c, { error: "confirmation_required", message: "Deleting a project permanently erases its data, labels and AI proposals. Repeat the request with confirm=<project_id> to proceed." }, 400);
  }
  // Controlled lifecycle: a project holding provenance records (H1 / AI proposals / H2) needs a second, explicit confirmation,
  // and a content-free tombstone (counts only) is written in the same transaction as the erasure.
  const cnt = async (sql: string) => Number((await c.env.DB.prepare(sql).bind(projectId).first<any>())?.n ?? 0);
  const counts = {
    h1: await cnt("SELECT COUNT(*) n FROM manual_labels WHERE project_id=? AND phase='normal'"),
    proposals: await cnt("SELECT COUNT(*) n FROM ai_proposals WHERE project_id=?"),
    h2: await cnt("SELECT COUNT(*) n FROM h2_decisions WHERE project_id=?"),
    bulk: await cnt("SELECT COUNT(*) n FROM bulk_accept_batches WHERE project_id=?"),
    reannotations: await cnt("SELECT COUNT(*) n FROM reannotations WHERE project_id=?")
  };
  if ((counts.h2 > 0 || counts.proposals > 0 || counts.reannotations > 0) && c.req.query("erase_provenance") !== "yes" && body?.erase_provenance !== "yes") {
    return json(c, { error: "provenance_present", message: "This project contains provenance records (AI proposals, final decisions or re-annotations). Export them first (Export → Provenance), then repeat the request with erase_provenance=yes to erase them permanently.", counts }, 409);
  }
  // Uploaded files in R2
  if (c.env.UPLOADS) {
    const ds = await c.env.DB.prepare("SELECT r2_key FROM datasets WHERE project_id=?").bind(projectId).all<{ r2_key: string }>();
    for (const d of ds.results ?? []) await c.env.UPLOADS.delete(d.r2_key);
  }
  // The project row goes first: the provenance triggers only protect rows of existing projects.
  const stmts = [
    c.env.DB.prepare("INSERT OR REPLACE INTO project_deletions(project_id,deleted_by_user_id,deleted_at,provenance_schema,h1_count,proposal_count,h2_count,bulk_batch_count,reannotation_count) VALUES(?,?,?,(SELECT provenance_schema FROM projects WHERE project_id=?),?,?,?,?,?)")
      .bind(projectId, user.userId, nowIso(), projectId, counts.h1, counts.proposals, counts.h2, counts.bulk, counts.reannotations),
    c.env.DB.prepare("PRAGMA defer_foreign_keys = on"), c.env.DB.prepare("DELETE FROM projects WHERE project_id=?").bind(projectId)];
  for (const t of PROJECT_SCOPED_TABLES) {
    // interaction_events are keyed by attempt, not project
    stmts.push(c.env.DB.prepare(`DELETE FROM ${t} WHERE project_id=?`).bind(projectId));
  }
  stmts.push(c.env.DB.prepare("DELETE FROM interaction_events WHERE attempt_id NOT IN (SELECT attempt_id FROM label_attempts)"));
  await c.env.DB.batch(stmts);
  return json(c, { ok: true });
});

app.post("/api/projects/:id/members", async (c) => {
  const projectId = c.req.param("id");
  const body = await readJsonBody<any>(c);
  if (!body || typeof body !== "object") return json(c, { error: "invalid_json" }, 400);
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!email) return json(c, { error: "email required" }, 400);
  const denied = await memberGuard(c, projectId);
  if (denied) return denied;
  const actorRole = await getMemberRole(c.env, projectId, getUser(c).userId);
  if (actorRole !== "owner" && actorRole !== "admin") {
    return json(c, { error: "forbidden_role", message: "Only project owners and admins can add members." }, 403);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(c, { error: "invalid_email" }, 400);
  const userId = await ensureUserForEmail(c.env, email);
  await c.env.DB.prepare(
    "INSERT INTO project_members(project_id,user_id,role,joined_at) VALUES(?,?,?,?) ON CONFLICT(project_id,user_id) DO UPDATE SET role=CASE WHEN project_members.role='owner' THEN 'owner' ELSE excluded.role END"
  ).bind(
    projectId,
    userId,
    ["coder", "reviewer", "guest", "admin"].includes(String(body.role ?? "")) ? String(body.role) : "coder",
    nowIso()
  ).run();
  // Notify existing members
  const existing = await c.env.DB.prepare("SELECT user_id FROM project_members WHERE project_id=? AND user_id!=?").bind(projectId, userId).all<{ user_id: string }>();
  c.executionCtx.waitUntil(notifyMemberJoined(c.env, projectId, email, (existing.results ?? []).map((m) => m.user_id)));
  return json(c, { ok: true, user_id: userId, ...(await activationForPasswordless(c.env, userId, email)) });
});

app.delete("/api/projects/:id/members/:userId", async (c) => {
  const projectId = c.req.param("id");
  const actor = getUser(c);
  const [project, actorMember] = await Promise.all([
    c.env.DB.prepare("SELECT owner_id FROM projects WHERE project_id=?").bind(projectId).first<{ owner_id: string }>(),
    c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?").bind(projectId, actor.userId).first<{ role: string }>()
  ]);
  const isOwner = project?.owner_id === actor.userId;
  const isAdmin = actorMember?.role === "admin";
  if (!isOwner && !isAdmin) return json(c, { error: "forbidden" }, 403);
  const targetId = c.req.param("userId");
  if (targetId === project?.owner_id) return json(c, { error: "cannot_remove_owner", message: "The project owner cannot be removed." }, 400);
  const res = await c.env.DB.prepare("DELETE FROM project_members WHERE project_id=? AND user_id=?").bind(projectId, targetId).run();
  if (!res.meta?.changes) return json(c, { error: "member_not_found" }, 404);
  // Labels and provenance the member already produced are kept; only access is removed.
  await appendAudit(c.env, projectId, actor.userId, "member.remove", "user", targetId, {});
  return json(c, { ok: true });
});

app.get("/api/projects/:id/members", async (c) => {
  const projectId = c.req.param("id");
  const denied = await memberGuard(c, projectId);
  if (denied) return denied;
  const rows = await c.env.DB.prepare(
    "SELECT pm.user_id,u.email,pm.role,pm.joined_at FROM project_members pm LEFT JOIN users u ON u.user_id=pm.user_id WHERE pm.project_id=?"
  ).bind(projectId).all();
  return json(c, { members: rows.results ?? [] });
});

const D1_FALLBACK_MAX_BYTES = 700 * 1024;
const CHUNK_MODES = new Set(["row_per_item", "dialogue_turns", "paragraphs", "sentences", "sliding_window", "custom_delimiter", "essay_sentences", "essay_paragraphs"]);

async function loadDatasetBytes(c: Context<{ Bindings: Env }>, projectId: string, ds: any): Promise<Uint8Array | null> {
  if (c.env.UPLOADS) {
    const obj = await c.env.UPLOADS.get(ds.r2_key);
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }
  const row = await c.env.DB.prepare("SELECT value FROM config WHERE project_id=? AND key=?")
    .bind(projectId, `dataset_content_b64:${ds.dataset_id}`).first<any>();
  return row?.value ? base64ToBytes(row.value) : null;
}

function importErrorResponse(c: any, status: number, parsed: { issues: ImportIssue[]; columns?: string[] }, message?: string) {
  const errors = parsed.issues.filter((i) => i.severity === "error");
  return json(c, {
    error: "import_validation_failed",
    message: message ?? errors[0]?.message ?? "The file could not be imported.",
    issues: parsed.issues,
    columns: parsed.columns ?? []
  }, status);
}

app.post("/api/projects/:id/datasets/upload", async (c) => {
  const projectId = c.req.param("id");
  const role = await getMemberRole(c.env, projectId, getUser(c).userId);
  if (role !== "owner" && role !== "admin") return json(c, { error: "forbidden_role", message: "Only project owners and admins can upload data." }, 403);
  const body = await readJsonBody<any>(c);
  if (!body) return json(c, { error: "invalid_json", message: "The upload request body was not valid JSON." }, 400);
  const missing = ["filename", "file_format"].find((f) => !body[f]) ?? (typeof body.content_base64 === "string" ? null : "content_base64");
  if (missing) return json(c, { error: "missing_field", field: missing, message: `Missing required field "${missing}".` }, 400);
  const maxBase64Chars = Math.floor((MAX_UPLOAD_BYTES * 4) / 3) + 8;
  if (String(body.content_base64).length > maxBase64Chars) {
    return json(c, { error: "payload_too_large", message: `The file exceeds the ${MAX_UPLOAD_BYTES / 1048576} MB limit.`, max_bytes: MAX_UPLOAD_BYTES }, 413);
  }
  const bytes = base64ToBytes(String(body.content_base64));
  if (!bytes) return json(c, { error: "invalid_base64", message: "The file content could not be decoded. Please re-select the file and try again." }, 400);
  const filename = sanitizeFilename(body.filename);
  const fileFormat = String(body.file_format).toLowerCase().replace(/^\./, "");
  const parsed = parseImport(fileFormat, bytes, {});
  // Fatal structural problems (not column-configuration problems) reject the upload outright.
  const fatal = parsed.issues.filter((i) => i.severity === "error" && !["TEXT_COLUMN_NOT_FOUND", "ID_COLUMN_NOT_FOUND", "SPEAKER_COLUMN_NOT_FOUND"].includes(i.code));
  if (fatal.length > 0) return importErrorResponse(c, 422, parsed);
  const datasetId = uid("ds_");
  const key = `${projectId}/${datasetId}/${filename}`;
  if (c.env.UPLOADS) {
    await c.env.UPLOADS.put(key, bytes);
  } else {
    if (bytes.length > D1_FALLBACK_MAX_BYTES) {
      return json(c, { error: "storage_unavailable", message: `File storage (R2) is not enabled on this deployment, and files above ${D1_FALLBACK_MAX_BYTES / 1024} KB cannot be stored without it. See DEPLOYMENT.md.` }, 507);
    }
    await c.env.DB.prepare("INSERT INTO config(project_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(project_id,key) DO UPDATE SET value=excluded.value")
      .bind(projectId, `dataset_content_b64:${datasetId}`, bytesToBase64(bytes), nowIso()).run();
  }
  await c.env.DB.prepare(
    "INSERT INTO datasets(dataset_id,project_id,filename,file_format,r2_key,row_count,chunk_config_json,status,uploaded_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
  ).bind(datasetId, projectId, filename, fileFormat, key, parsed.stats.records, "{}", "uploaded", getUser(c).userId, nowIso()).run();
  return json(c, {
    dataset_id: datasetId,
    format: fileFormat,
    columns: parsed.columns,
    text_column: parsed.textColumn,
    records: parsed.stats.records,
    preview: parsed.rows.slice(0, 20),
    issues: parsed.issues
  });
});

app.post("/api/projects/:id/datasets/:datasetId/preview", async (c) => {
  const projectId = c.req.param("id");
  const datasetId = c.req.param("datasetId");
  const ds = await c.env.DB.prepare("SELECT * FROM datasets WHERE dataset_id=? AND project_id=?").bind(datasetId, projectId).first<any>();
  if (!ds) return json(c, { error: "dataset_not_found" }, 404);
  const bytes = await loadDatasetBytes(c, projectId, ds);
  if (!bytes) return json(c, { error: "dataset_content_missing", message: "The stored file could not be found. Please upload it again." }, 404);
  const cfg = parseJsonSafe<any>(ds.chunk_config_json, {});
  const parsed = parseImport(ds.file_format, bytes, { textColumn: cfg.text_column, idColumn: cfg.id_column, speakerColumn: cfg.speaker_column, mode: cfg.mode });
  return json(c, { columns: parsed.columns, text_column: parsed.textColumn, records: parsed.stats.records, preview: parsed.rows.slice(0, 20), issues: parsed.issues });
});

app.post("/api/projects/:id/datasets/:datasetId/configure", async (c) => {
  const projectId = c.req.param("id");
  const role = await getMemberRole(c.env, projectId, getUser(c).userId);
  if (role !== "owner" && role !== "admin") return json(c, { error: "forbidden_role" }, 403);
  const body = await readJsonBody<any>(c);
  if (!body || typeof body !== "object") return json(c, { error: "invalid_json", message: "Configuration must be a JSON object." }, 400);
  const mode = body.mode ?? "row_per_item";
  if (!CHUNK_MODES.has(mode)) return json(c, { error: "invalid_config", field: "mode", message: `Unknown chunking mode "${mode}". Allowed: ${[...CHUNK_MODES].join(", ")}.` }, 400);
  if (mode === "custom_delimiter" && body.custom_delimiter) {
    try { new RegExp(String(body.custom_delimiter)); } catch { return json(c, { error: "invalid_config", field: "custom_delimiter", message: "The custom delimiter is not a valid regular expression." }, 400); }
    if (String(body.custom_delimiter).length > 100) return json(c, { error: "invalid_config", field: "custom_delimiter", message: "The custom delimiter is too long (max 100 characters)." }, 400);
  }
  const res = await c.env.DB.prepare("UPDATE datasets SET chunk_config_json=? WHERE dataset_id=? AND project_id=?")
    .bind(JSON.stringify(body), c.req.param("datasetId"), projectId).run();
  if ((res.meta?.changes ?? 0) === 0) return json(c, { error: "dataset_not_found" }, 404);
  return json(c, { ok: true });
});

app.post("/api/projects/:id/datasets/:datasetId/process", async (c) => {
  const projectId = c.req.param("id");
  const datasetId = c.req.param("datasetId");
  const role = await getMemberRole(c.env, projectId, getUser(c).userId);
  if (role !== "owner" && role !== "admin") return json(c, { error: "forbidden_role" }, 403);
  const ds = await c.env.DB.prepare("SELECT * FROM datasets WHERE dataset_id=? AND project_id=?").bind(datasetId, projectId).first<any>();
  if (!ds) return json(c, { error: "dataset_not_found" }, 404);
  const bytes = await loadDatasetBytes(c, projectId, ds);
  if (!bytes) return json(c, { error: "dataset_content_missing", message: "The stored file could not be found. Please upload it again." }, 404);
  const cfg = parseJsonSafe<any>(ds.chunk_config_json, { mode: "row_per_item" });
  const parsed = parseImport(ds.file_format, bytes, { textColumn: cfg.text_column, idColumn: cfg.id_column, speakerColumn: cfg.speaker_column, mode: cfg.mode });
  if (!parsed.ok) {
    await c.env.DB.prepare("UPDATE datasets SET status='error', error_message=? WHERE dataset_id=?").bind(parsed.issues.find((i) => i.severity === "error")?.message ?? "invalid", datasetId).run();
    return importErrorResponse(c, 422, parsed);
  }
  const chunks = chunkData({ columns: parsed.columns, rows: parsed.rows }, { ...cfg, text_column: cfg.text_column ?? parsed.textColumn ?? undefined });
  if (chunks.length === 0) {
    return importErrorResponse(c, 422, { issues: [...parsed.issues, { severity: "error", code: "NO_ITEMS", message: `The chosen chunking mode "${cfg.mode ?? "row_per_item"}" produced no text items from this file.`, hint: "Try mode row_per_item, or check that the text column is not empty." }], columns: parsed.columns });
  }
  const inUse = await c.env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM manual_labels ml JOIN data_items di ON di.item_id=ml.item_id WHERE di.project_id=? AND di.dataset_id=?) + (SELECT COUNT(*) FROM ai_proposals ap JOIN data_items di ON di.item_id=ap.item_id WHERE di.project_id=? AND di.dataset_id=?) AS n"
  ).bind(projectId, datasetId, projectId, datasetId).first<any>();
  if (Number(inUse?.n ?? 0) > 0) {
    return json(c, { error: "dataset_in_use", message: "This dataset already has coding records. Re-processing would orphan them, so it is blocked. Upload the data as a new dataset instead." }, 409);
  }
  // Replace this dataset's items only after the new ones are known to be good; a failure mid-way
  // leaves the dataset flagged 'error' rather than silently half-imported.
  const now = nowIso();
  const idColumn = sourceIdColumn(parsed.columns, parsed.rows, cfg.id_column);
  const sourceIdOf = (chunk: { context_json?: Record<string, unknown> }): string => {
    if (!idColumn) return "";
    const ctx = chunk.context_json ?? {};
    const row = typeof ctx.source_record === "number" ? parsed.rows[ctx.source_record - 1] : ctx;
    const v = (row as Record<string, unknown> | undefined)?.[idColumn];
    return typeof v === "string" ? v.trim() : v == null ? "" : String(v);
  };
  const stmts: D1PreparedStatement[] = [c.env.DB.prepare("DELETE FROM data_items WHERE project_id=? AND dataset_id=?").bind(projectId, datasetId)];
  const base = Number((await c.env.DB.prepare("SELECT COALESCE(MAX(ordering),0) AS m FROM data_items WHERE project_id=? AND dataset_id<>?").bind(projectId, datasetId).first<any>())?.m ?? 0);
  chunks.forEach((chunk) => {
    stmts.push(c.env.DB.prepare(
      "INSERT INTO data_items(item_id,dataset_id,project_id,ordering,content_text,context_json,meta_json,source_row,chunk_index,parent_doc_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(uid("itm_"), datasetId, projectId, base + chunk.ordering, chunk.content_text, JSON.stringify(chunk.context_json ?? {}), JSON.stringify(sourceIdOf(chunk) ? { source_id: sourceIdOf(chunk) } : {}), null, chunk.chunk_index ?? chunk.ordering, chunk.parent_doc_id ?? null, now));
  });
  try {
    const BATCH = 100;
    for (let i = 0; i < stmts.length; i += BATCH) await c.env.DB.batch(stmts.slice(i, i + BATCH));
    await c.env.DB.prepare("UPDATE datasets SET row_count=?, status='ready', error_message=NULL WHERE dataset_id=?").bind(chunks.length, datasetId).run();
  } catch (e) {
    console.error("process dataset failed", e);
    await c.env.DB.prepare("UPDATE datasets SET status='error', error_message='database_write_failed' WHERE dataset_id=?").bind(datasetId).run();
    return json(c, { error: "database_write_failed", message: "Saving the items failed. No partial import was marked ready; please retry." }, 500);
  }
  return json(c, { ok: true, count: chunks.length, issues: parsed.issues });
});

app.get("/api/projects/:id/datasets", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM datasets WHERE project_id=? ORDER BY created_at DESC").bind(c.req.param("id")).all();
  return json(c, { datasets: rows.results ?? [] });
});

app.get("/api/projects/:id/data-items", async (c) => {
  const projectId = c.req.param("id");
  const limit = parseLimit(c.req.query("limit"), 200, 1000);
  const cursor = Number(c.req.query("cursor") ?? 0);
  const rows = await c.env.DB.prepare(
    "SELECT rowid,* FROM data_items WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?"
  ).bind(projectId, cursor, limit).all<any>();
  const results = rows.results ?? [];
  const nextCursor = results.length > 0 ? Number(results[results.length - 1].rowid ?? cursor) : cursor;
  return json(c, {
    items: results.map(({ rowid, ...rest }: any) => rest),
    paging: { cursor, limit, next_cursor: nextCursor, has_more: results.length === limit }
  });
});

app.get("/api/projects/:id/data-items/:itemId", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM data_items WHERE project_id=? AND item_id=?").bind(c.req.param("id"), c.req.param("itemId")).first();
  return json(c, { item: row });
});

app.get("/api/projects/:id/coding-scheme", async (c) => {
  const scheme = await getActiveScheme(c.env, c.req.param("id"));
  return json(c, scheme);
});

/** Validate a codebook and refuse to remove/rename codes that existing coding records already use. */
async function validateCodebookChange(env: Env, projectId: string, labels: unknown): Promise<{ error: string; message: string; codes?: string[] } | null> {
  if (!Array.isArray(labels) || labels.length < 2) return { error: "invalid_codebook", message: "A codebook needs at least two codes." };
  if (labels.length > 50) return { error: "invalid_codebook", message: "A codebook can have at most 50 codes." };
  const seen = new Set<string>();
  for (const l of labels as any[]) {
    const code = typeof l?.code === "string" ? l.code : "";
    if (!code.trim() || code.length > 64) return { error: "invalid_codebook", message: "Every code needs a non-empty name of at most 64 characters." };
    if (seen.has(code)) return { error: "invalid_codebook", message: `Code "${code}" appears more than once.` };
    seen.add(code);
  }
  const used = await env.DB.prepare(
    `SELECT DISTINCT label AS code FROM manual_labels WHERE project_id=?
     UNION SELECT DISTINCT final_label FROM h2_decisions WHERE project_id=?
     UNION SELECT DISTINCT proposed_label FROM ai_proposals WHERE project_id=? AND status='valid'`
  ).bind(projectId, projectId, projectId).all<{ code: string }>();
  const removed = (used.results ?? []).map((r) => r.code).filter((c) => c && !seen.has(c));
  if (removed.length) return { error: "codes_in_use", codes: removed, message: `These codes are already used by coding records and cannot be removed or renamed: ${removed.join(", ")}. Add new codes instead, or start a new project.` };
  return null;
}

app.post("/api/projects/:id/coding-scheme", async (c) => {
  const projectId = c.req.param("id");
  const body = await readJsonBody<any>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const bad = await validateCodebookChange(c.env, projectId, body.labels);
  if (bad) return json(c, bad, bad.error === "codes_in_use" ? 409 : 400);
  const current = await getActiveScheme(c.env, projectId);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE coding_schemes SET is_active=0 WHERE project_id=?").bind(projectId),
    c.env.DB.prepare("INSERT INTO coding_schemes(scheme_id,project_id,version,labels_json,created_by,change_note,is_active,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .bind(uid("scheme_"), projectId, (current.version ?? 0) + 1, JSON.stringify(body.labels), getUser(c).userId, String(body.change_note ?? "").slice(0, 500), 1, nowIso())
  ]);
  return json(c, { ok: true, version: (current.version ?? 0) + 1 });
});

app.get("/api/projects/:id/coding-scheme/history", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM coding_schemes WHERE project_id=? ORDER BY version DESC").bind(c.req.param("id")).all();
  return json(c, { history: rows.results ?? [] });
});

app.post("/api/projects/:id/assignments/generate", async (c) => {
  const projectId = c.req.param("id");
  const members = await c.env.DB.prepare("SELECT user_id FROM project_members WHERE project_id=?").bind(projectId).all<{ user_id: string }>();
  const items = await c.env.DB.prepare("SELECT item_id, ordering FROM data_items WHERE project_id=? ORDER BY ordering").bind(projectId).all<{ item_id: string; ordering: number }>();
  const existingRows = await c.env.DB.prepare(
    "SELECT DISTINCT user_id, item_id FROM assignments WHERE project_id=? AND phase='normal' AND task='manual'"
  ).bind(projectId).all<{ user_id: string; item_id: string }>();
  const existingUsers = new Set<string>();
  const existingItems = new Set<string>();
  for (const row of existingRows.results ?? []) {
    existingUsers.add(row.user_id);
    existingItems.add(row.item_id);
  }
  const memberIds = (members.results ?? []).map((m) => m.user_id);
  const itemsList = items.results ?? [];
  const newMembers = memberIds.filter((id) => !existingUsers.has(id));
  const newItems = itemsList.filter((it) => !existingItems.has(it.item_id));
  const existingMemberIds = memberIds.filter((id) => existingUsers.has(id));
  const statements: D1PreparedStatement[] = [];
  for (const userId of newMembers) {
    for (const it of itemsList) {
      statements.push(
        c.env.DB.prepare(
          "INSERT INTO assignments(project_id,user_id,item_id,phase,task,status,ordering,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_id,user_id,item_id,phase,task) DO NOTHING"
        ).bind(projectId, userId, it.item_id, "normal", "manual", "todo", it.ordering, nowIso())
      );
    }
  }
  for (const userId of existingMemberIds) {
    for (const it of newItems) {
      statements.push(
        c.env.DB.prepare(
          "INSERT INTO assignments(project_id,user_id,item_id,phase,task,status,ordering,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_id,user_id,item_id,phase,task) DO NOTHING"
        ).bind(projectId, userId, it.item_id, "normal", "manual", "todo", it.ordering, nowIso())
      );
    }
  }
  const BATCH_SIZE = 100;
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await c.env.DB.batch(statements.slice(i, i + BATCH_SIZE));
  }
  return json(c, {
    ok: true,
    members: memberIds.length,
    items: itemsList.length,
    inserted_candidates: statements.length,
    new_members: newMembers.length,
    new_items: newItems.length
  });
});

app.get("/api/projects/:id/assignments/my", async (c) => {
  const user = getUser(c);
  const rows = await c.env.DB.prepare("SELECT * FROM assignments WHERE project_id=? AND user_id=? ORDER BY ordering").bind(c.req.param("id"), user.userId).all();
  return json(c, { assignments: rows.results ?? [] });
});

app.get("/api/projects/:id/assignments/progress", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT user_id, SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done, COUNT(*) AS total FROM assignments WHERE project_id=? GROUP BY user_id"
  ).bind(c.req.param("id")).all();
  return json(c, { progress: rows.results ?? [] });
});

app.get("/api/projects/:id/labeling/next", async (c) => {
  const user = getUser(c);
  const phase = c.req.query("phase") ?? "normal";
  const task = c.req.query("task") ?? "manual";
  const [row, prog] = await Promise.all([
    c.env.DB.prepare(
      "SELECT a.item_id, d.content_text, d.context_json, CASE WHEN json_valid(d.meta_json) THEN json_extract(d.meta_json,'$.source_id') END AS source_id, d.parent_doc_id AS doc_id, d.chunk_index AS unit_index FROM assignments a INNER JOIN data_items d ON d.item_id=a.item_id WHERE a.project_id=? AND a.user_id=? AND a.phase=? AND a.task=? AND a.status='todo' ORDER BY a.ordering LIMIT 1"
    ).bind(c.req.param("id"), user.userId, phase, task).first<any>(),
    c.env.DB.prepare(
      "SELECT SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done, COUNT(*) AS total FROM assignments WHERE project_id=? AND user_id=? AND phase=? AND task=?"
    ).bind(c.req.param("id"), user.userId, phase, task).first<any>()
  ]);
  return json(c, { item: row, progress: { done: Number(prog?.done ?? 0), total: Number(prog?.total ?? 0) } });
});

/** Parent-document text around a unit (document/essay chunk modes only). Text only: no labels or AI output. */
app.get("/api/projects/:id/items/:itemId/document-context", async (c) => {
  const projectId = c.req.param("id");
  if (!(await getMemberRole(c.env, projectId, getUser(c).userId))) return json(c, { error: "forbidden_role" }, 403);
  const ctx = await getDocumentContext(c.env, projectId, c.req.param("itemId"));
  if (!ctx) {
    const exists = await c.env.DB.prepare("SELECT 1 AS ok FROM data_items WHERE project_id=? AND item_id=?").bind(projectId, c.req.param("itemId")).first();
    return exists ? json(c, { document: null }) : json(c, { error: "item_not_found" }, 404);
  }
  return json(c, { document: ctx });
});

app.post("/api/projects/:id/labeling/submit", async (c) => {
  const user = getUser(c);
  const projectId = c.req.param("id");
  const role = await getMemberRole(c.env, projectId, user.userId);
  if (!roleCanLabel(role)) return json(c, { error: "forbidden_role" }, 403);
  const body = await readJsonBody<any>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const missing = requireFields(body, ["item_id", "label"]);
  if (missing) return json(c, { error: "missing_field", field: missing }, 400);
  const phase = body.phase ?? "normal";
  const scheme = await getActiveScheme(c.env, projectId);
  const allowedLabels = new Set<string>((scheme.labels ?? []).map((x: any) => String(x.code)));
  const [itemExists, assignment] = await Promise.all([
    c.env.DB.prepare("SELECT 1 AS ok FROM data_items WHERE project_id=? AND item_id=? LIMIT 1")
      .bind(projectId, body.item_id).first<{ ok: number }>(),
    c.env.DB.prepare(
      "SELECT status FROM assignments WHERE project_id=? AND user_id=? AND item_id=? AND phase=? AND task='manual' LIMIT 1"
    ).bind(projectId, user.userId, body.item_id, phase).first<{ status: string }>()
  ]);
  const submitValidation = validateLabelingSubmission({
    label: String(body.label),
    allowedLabels,
    itemExists: Boolean(itemExists),
    assignmentStatus: assignment?.status ?? null
  });
  if (submitValidation) return json(c, { error: submitValidation.error }, submitValidation.status);
  const attemptId = uid("attempt_");
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO manual_labels(project_id,user_id,item_id,phase,label,scheme_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_id,user_id,item_id,phase) DO UPDATE SET label=excluded.label, updated_at=excluded.updated_at"
    ).bind(projectId, user.userId, body.item_id, phase, body.label, scheme.version ?? 1, nowIso(), nowIso()),
    c.env.DB.prepare("UPDATE assignments SET status='done' WHERE project_id=? AND user_id=? AND item_id=? AND phase=? AND task='manual'")
      .bind(projectId, user.userId, body.item_id, phase),
    c.env.DB.prepare(
      "INSERT INTO label_attempts(attempt_id,project_id,user_id,item_id,phase,task,llm_mode,selected_option,display_at_epoch_ms,answer_at_epoch_ms,active_ms,hidden_ms,idle_ms,hidden_count,blur_count,is_valid,invalid_reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(
      attemptId,
      projectId,
      user.userId,
      body.item_id,
      phase,
      "manual",
      null,
      body.label,
      body.attempt?.display_at_epoch_ms ?? null,
      body.attempt?.answer_at_epoch_ms ?? null,
      body.attempt?.active_ms ?? null,
      body.attempt?.hidden_ms ?? null,
      body.attempt?.idle_ms ?? null,
      body.attempt?.hidden_count ?? 0,
      body.attempt?.blur_count ?? 0,
      1,
      "",
      nowIso()
    )
  ]);
  c.executionCtx.waitUntil(appendAudit(c.env, projectId, user.userId, "label.submit", "item", body.item_id, { label: body.label, phase }));
  c.executionCtx.waitUntil(fireProjectWebhooks(c.env, projectId, "label.submitted", { item_id: body.item_id, label: body.label }));
  return json(c, { ok: true });
});

app.post("/api/projects/:id/labeling/undo", async (c) => {
  const user = getUser(c);
  const body = await readJsonBody<any>(c);
  if (!body?.item_id) return json(c, { error: "missing_field", field: "item_id" }, 400);
  // H1 must stay independent of AI: once Phase 2 has ever been opened, H1 can no longer be withdrawn.
  const openedAt = await c.env.DB.prepare("SELECT value FROM config WHERE project_id=? AND key='phase2_opened_at'").bind(c.req.param("id")).first<any>();
  if (openedAt) return json(c, { error: "h1_locked", message: "Phase 2 has been opened for this project, so Phase 1 labels can no longer be undone (this keeps H1 independent of the AI proposal)." }, 409);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM manual_labels WHERE project_id=? AND user_id=? AND item_id=? AND phase=?").bind(c.req.param("id"), user.userId, body.item_id, body.phase ?? "normal"),
    c.env.DB.prepare("UPDATE assignments SET status='todo' WHERE project_id=? AND user_id=? AND item_id=? AND phase=? AND task='manual'").bind(c.req.param("id"), user.userId, body.item_id, body.phase ?? "normal")
  ]);
  return json(c, { ok: true });
});

app.get("/api/projects/:id/labeling/item/:itemId", async (c) => {
  const user = getUser(c);
  const itemId = c.req.param("itemId");
  const projectId = c.req.param("id");
  const [item, my] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM data_items WHERE project_id=? AND item_id=?").bind(projectId, itemId).first<any>(),
    c.env.DB.prepare("SELECT label FROM manual_labels WHERE project_id=? AND user_id=? AND item_id=? ORDER BY updated_at DESC LIMIT 1").bind(projectId, user.userId, itemId).first<any>()
  ]);
  // AI output is NEVER returned by this endpoint. The only channel is /phase2/units and /phase2/proposal, which
  // gate on H1, record the exposure and attribute exactly one proposal id. llm_label is kept (null) for client compatibility.
  const llm: string | null = null;
  return json(c, { item, my_label: my?.label ?? null, llm_label: llm });
});

app.get("/api/projects/:id/labeling/item/:itemId/comparison", async (c) => {
  const user = getUser(c);
  const projectId = c.req.param("id");
  const data = await c.env.DB.prepare("SELECT label AS manual_label FROM manual_labels WHERE project_id=? AND item_id=? AND user_id=? ORDER BY updated_at DESC LIMIT 1")
    .bind(projectId, c.req.param("itemId"), user.userId).first<any>();
  if (!data) return json(c, { comparison: null });
  const d = await c.env.DB.prepare("SELECT final_label, proposed_label FROM h2_decisions WHERE project_id=? AND user_id=? AND item_id=?").bind(projectId, user.userId, c.req.param("itemId")).first<any>();
  // predicted_label is only revealed for a unit the caller has already DECIDED (the proposal they were shown and acted on).
  return json(c, { comparison: { manual_label: data.manual_label, predicted_label: d?.proposed_label ?? null, accepted_label: d?.final_label ?? null, confidence: null, reasoning: null } });
});

// Superseded by /api/projects/:id/phase2/* (E1). The old endpoints overwrote proposals per item, stored a single
// shared "accepted" slot (so participants overwrote each other), and exposed AI output before H1.
const LEGACY_LLM_GONE = (c: any) => json(c, {
  error: "endpoint_replaced",
  message: "This endpoint was replaced by the provenance-preserving Phase 2 API: POST /api/projects/:id/phase2/proposal, /phase2/decide and /phase2/accept-all. See docs/API.md.",
  replaced_by: "/api/projects/:id/phase2/"
}, 410);
app.post("/api/projects/:id/llm/run", LEGACY_LLM_GONE);
app.post("/api/projects/:id/llm/run-batch", LEGACY_LLM_GONE);
app.post("/api/projects/:id/llm/accept", LEGACY_LLM_GONE);

app.get("/api/projects/:id/llm/custom/count", async (c) => {
  const itemId = c.req.query("item_id");
  if (!itemId) return json(c, { error: "item_id required" }, 400);
  const count = await getCustomPromptCount(c.env, c.req.param("id"), itemId);
  return json(c, { count, max: CUSTOM_PROMPT_MAX, exhausted: count >= CUSTOM_PROMPT_MAX });
});

app.post("/api/llm/ping", async (c) => json(c, await pingLlm(c.env)));

app.get("/api/projects/:id/prompts", async (c) => {
  const rows = await c.env.DB.prepare("SELECT prompt_key,prompt_text FROM prompts WHERE project_id=?").bind(c.req.param("id")).all<any>();
  const map: Record<string, string> = {};
  for (const r of rows.results ?? []) map[r.prompt_key] = r.prompt_text;
  return json(c, { prompt1: map.prompt1 ?? "", prompt2: map.prompt2 ?? "" });
});

app.post("/api/projects/:id/prompts", async (c) => {
  const body = await readJsonBody<any>(c);
  if (!body || typeof body !== "object") return json(c, { error: "invalid_json" }, 400);
  if (body.prompt1 != null) await c.env.DB.prepare("INSERT INTO prompts(project_id,prompt_key,prompt_text,version,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(project_id,prompt_key) DO UPDATE SET prompt_text=excluded.prompt_text, version=prompts.version+1, updated_at=excluded.updated_at").bind(c.req.param("id"), "prompt1", body.prompt1, 1, nowIso()).run();
  if (body.prompt2 != null) await c.env.DB.prepare("INSERT INTO prompts(project_id,prompt_key,prompt_text,version,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(project_id,prompt_key) DO UPDATE SET prompt_text=excluded.prompt_text, version=prompts.version+1, updated_at=excluded.updated_at").bind(c.req.param("id"), "prompt2", body.prompt2, 1, nowIso()).run();
  return json(c, { ok: true });
});

// ── V3: AI codebook, few-shot, presence, audit, webhooks, spans, analytics ──
app.post("/api/projects/:id/ai/suggest-codebook", async (c) => {
  const projectId = c.req.param("id");
  const body = await readJsonBody<{ sample_limit?: number }>(c);
  const limit = Math.min(100, Math.max(5, Number(body?.sample_limit ?? 50)));
  const rows = await c.env.DB.prepare("SELECT content_text FROM data_items WHERE project_id=? ORDER BY ordering LIMIT ?").bind(projectId, limit).all<{ content_text: string }>();
  const samples = (rows.results ?? []).map((r) => r.content_text).filter(Boolean);
  if (samples.length === 0) return json(c, { error: "no_data_items" }, 400);
  const demoCaller = await userIsDemo(c.env, getUser(c).userId);
  const suggested = await suggestCodebookFromSamples(c.env, samples.slice(0, 12), { forceMock: demoCaller });
  if (!suggested.raw) {
    const message = c.env.LLM_FORCE_MOCK === "true" || demoCaller
      ? "This deployment runs in demonstration mode and does not contact language-model providers."
      : "No language-model provider answered. Configure a provider key (see docs/DEPLOYMENT.md) and try again.";
    return json(c, { error: "llm_unavailable", message }, 503);
  }
  if (!suggested.labels.length) return json(c, { error: "llm_unparseable", message: "The model's answer did not contain a usable list of codes. Try again.", raw: suggested.raw.slice(0, 2000) }, 502);
  return json(c, { labels: suggested.labels, raw: suggested.raw });
});

app.get("/api/projects/:id/few-shot", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM project_few_shot WHERE project_id=? ORDER BY sort_order").bind(c.req.param("id")).all();
  return json(c, { examples: rows.results ?? [] });
});

app.post("/api/projects/:id/few-shot", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const body = await readJsonBody<{ examples?: Array<{ item_id: string; example_label: string; note?: string }> }>(c);
  if (!body?.examples || !Array.isArray(body.examples)) return json(c, { error: "examples required" }, 400);
  await c.env.DB.prepare("DELETE FROM project_few_shot WHERE project_id=?").bind(projectId).run();
  const stmts: D1PreparedStatement[] = [];
  let order = 0;
  for (const ex of body.examples.slice(0, 20)) {
    stmts.push(
      c.env.DB.prepare(
        "INSERT INTO project_few_shot(id,project_id,item_id,example_label,note,sort_order,created_at) VALUES(?,?,?,?,?,?,?)"
      ).bind(uid("fs_"), projectId, ex.item_id, ex.example_label, ex.note ?? "", order++, nowIso())
    );
  }
  if (stmts.length) await c.env.DB.batch(stmts);
  await appendAudit(c.env, projectId, user.userId, "few_shot.update", "project", projectId, { count: stmts.length });
  return json(c, { ok: true, count: stmts.length });
});

app.post("/api/projects/:id/presence", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const body = await readJsonBody<{ item_id?: string | null }>(c);
  await c.env.DB.prepare(
    "INSERT INTO presence_sessions(project_id,user_id,item_id,last_seen_at) VALUES(?,?,?,?) ON CONFLICT(project_id,user_id) DO UPDATE SET item_id=excluded.item_id, last_seen_at=excluded.last_seen_at"
  ).bind(projectId, user.userId, body?.item_id ?? null, nowIso()).run();
  return json(c, { ok: true });
});

app.get("/api/projects/:id/presence", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT ps.user_id, ps.item_id, ps.last_seen_at, u.display_name, u.email FROM presence_sessions ps LEFT JOIN users u ON u.user_id=ps.user_id WHERE ps.project_id=? AND ps.last_seen_at > datetime('now', '-2 minutes')"
  ).bind(c.req.param("id")).all();
  return json(c, { online: rows.results ?? [] });
});

app.get("/api/projects/:id/audit-log", async (c) => {
  const user = getUser(c);
  const member = await c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
    .bind(c.req.param("id"), user.userId).first<{ role: string }>();
  if (!member || (member.role !== "owner" && member.role !== "admin")) return json(c, { error: "forbidden" }, 403);
  const rows = await c.env.DB.prepare("SELECT * FROM audit_log WHERE project_id=? ORDER BY created_at DESC LIMIT 500").bind(c.req.param("id")).all();
  return json(c, { entries: rows.results ?? [] });
});

app.get("/api/projects/:id/webhooks", async (c) => {
  const user = getUser(c);
  const member = await c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
    .bind(c.req.param("id"), user.userId).first<{ role: string }>();
  if (!member || (member.role !== "owner" && member.role !== "admin")) return json(c, { error: "forbidden" }, 403);
  const rows = await c.env.DB.prepare("SELECT webhook_id, url, events_json, enabled, created_at FROM project_webhooks WHERE project_id=?").bind(c.req.param("id")).all();
  return json(c, { webhooks: rows.results ?? [] });
});

app.post("/api/projects/:id/webhooks", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const member = await c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
    .bind(projectId, user.userId).first<{ role: string }>();
  if (!member || (member.role !== "owner" && member.role !== "admin")) return json(c, { error: "forbidden" }, 403);
  const body = await readJsonBody<{ url?: string; events?: string[]; secret?: string }>(c);
  if (!body?.url) return json(c, { error: "url required" }, 400);
  try {
    const u = new URL(body.url);
    const host = u.hostname.toLowerCase();
    const privateHost = host === "localhost" || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host.endsWith(".local") || host === "[::1]";
    if (u.protocol !== "https:" || privateHost) return json(c, { error: "invalid_webhook_url", message: "Webhook URLs must use https:// and a public host." }, 400);
  } catch {
    return json(c, { error: "invalid_webhook_url", message: "That is not a valid URL." }, 400);
  }
  const id = uid("wh_");
  await c.env.DB.prepare(
    "INSERT INTO project_webhooks(webhook_id,project_id,url,secret,events_json,enabled,created_at) VALUES(?,?,?,?,?,?,?)"
  ).bind(id, projectId, body.url, body.secret ?? null, JSON.stringify(body.events ?? ["*"]), 1, nowIso()).run();
  await appendAudit(c.env, projectId, user.userId, "webhook.create", "webhook", id, {});
  return json(c, { ok: true, webhook_id: id });
});

app.delete("/api/projects/:id/webhooks/:webhookId", async (c) => {
  const user = getUser(c);
  const member = await c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
    .bind(c.req.param("id"), user.userId).first<{ role: string }>();
  if (!member || (member.role !== "owner" && member.role !== "admin")) return json(c, { error: "forbidden" }, 403);
  await c.env.DB.prepare("DELETE FROM project_webhooks WHERE project_id=? AND webhook_id=?").bind(c.req.param("id"), c.req.param("webhookId")).run();
  return json(c, { ok: true });
});

app.get("/api/projects/:id/span-annotations", async (c) => {
  const itemId = c.req.query("item_id");
  if (!itemId) return json(c, { error: "item_id required" }, 400);
  const rows = await c.env.DB.prepare("SELECT * FROM span_annotations WHERE project_id=? AND item_id=? ORDER BY start_offset")
    .bind(c.req.param("id"), itemId).all();
  return json(c, { spans: rows.results ?? [] });
});

app.post("/api/projects/:id/span-annotations", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const role = await getMemberRole(c.env, projectId, user.userId);
  if (!roleCanLabel(role)) return json(c, { error: "forbidden_role" }, 403);
  const body = await readJsonBody<{ item_id?: string; start_offset?: number; end_offset?: number; label?: string }>(c);
  if (!body?.item_id || body.start_offset == null || body.end_offset == null || !body.label) return json(c, { error: "invalid_body" }, 400);
  const item = await c.env.DB.prepare("SELECT content_text FROM data_items WHERE project_id=? AND item_id=?").bind(projectId, body.item_id).first<{ content_text: string }>();
  if (!item) return json(c, { error: "item_not_found" }, 404);
  const start = Number(body.start_offset);
  const end = Number(body.end_offset);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > String(item.content_text ?? "").length) {
    return json(c, { error: "invalid_offsets", message: "Offsets must satisfy 0 ≤ start < end ≤ text length." }, 400);
  }
  const scheme = await getActiveScheme(c.env, projectId);
  const allowed = new Set((scheme.labels ?? []).map((x: any) => String(x.code)));
  if (!allowed.has(String(body.label))) return json(c, { error: "invalid_label" }, 400);
  const id = uid("span_");
  await c.env.DB.prepare(
    "INSERT INTO span_annotations(span_id,project_id,item_id,user_id,start_offset,end_offset,label,scheme_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
  ).bind(id, projectId, body.item_id, user.userId, start, end, body.label, scheme.version ?? 1, nowIso(), nowIso()).run();
  return json(c, { ok: true, span_id: id });
});

app.post("/api/projects/:id/integrations/survey-import", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const member = await c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
    .bind(projectId, user.userId).first<{ role: string }>();
  if (!member || (member.role !== "owner" && member.role !== "admin")) {
    return json(c, { error: "forbidden" }, 403);
  }
  const body = await readJsonBody<{
    provider?: "qualtrics" | "surveymonkey";
    api_token?: string;
    datacenter?: string;
    survey_id?: string;
    text_field?: string;
  }>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const out = await runSurveyImport(c.env, projectId, user.userId, body);
  if (!out.ok) return json(c, out, 400);
  await appendAudit(c.env, projectId, user.userId, "survey_import", "project", projectId, { imported: out.imported, provider: body.provider });
  return json(c, { ok: true, imported: out.imported, provider: body.provider ?? "qualtrics" });
});

app.get("/api/projects/:id/analytics/productivity", async (c) => {
  const projectId = c.req.param("id");
  const perUser = await c.env.DB.prepare(
    "SELECT user_id, COUNT(*) AS labels, AVG(active_ms) AS avg_ms FROM label_attempts WHERE project_id=? AND task='manual' AND is_valid=1 GROUP BY user_id"
  ).bind(projectId).all();
  return json(c, { per_user: perUser.results ?? [] });
});

app.get("/api/projects/:id/analytics/eta", async (c) => {
  const projectId = c.req.param("id");
  const [assign, done] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM assignments WHERE project_id=? AND status='todo'").bind(projectId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM assignments WHERE project_id=? AND status='done'").bind(projectId).first<any>()
  ]);
  const todo = Number(assign?.n ?? 0);
  const completed = Number(done?.n ?? 0);
  const rateRow = await c.env.DB.prepare(
    "SELECT AVG(active_ms) AS avg_ms FROM label_attempts WHERE project_id=? AND task='manual' AND is_valid=1"
  ).bind(projectId).first<any>();
  // Without any timed label there is no basis for an estimate, so none is given.
  const avgMs = rateRow?.avg_ms == null ? null : Number(rateRow.avg_ms);
  const etaHours = todo === 0 ? 0 : avgMs == null ? null : Math.round(((todo * avgMs) / 3600000) * 10) / 10;
  return json(c, { todo_assignments: todo, completed_assignments: completed, estimated_hours_remaining: etaHours });
});

app.get("/api/projects/:id/analytics/phase-evolution", async (c) => {
  const projectId = c.req.param("id");
  const manual = await c.env.DB.prepare("SELECT phase, label, COUNT(*) AS cnt FROM manual_labels WHERE project_id=? GROUP BY phase, label").bind(projectId).all();
  return json(c, { by_phase: manual.results ?? [] });
});

app.get("/api/projects/:id/irr/drill", async (c) => {
  const projectId = c.req.param("id");
  const q = c.req.query("max_agreement") ?? c.req.query("max_kappa");
  const max = q != null && Number.isFinite(Number(q)) ? Number(q) : 0.5;
  const snap = await c.env.DB.prepare("SELECT per_category_json, snapshot_id FROM irr_snapshots WHERE project_id=? ORDER BY calculated_at DESC LIMIT 1")
    .bind(projectId).first<any>();
  const per = parseJsonSafe<Record<string, number | null>>(snap?.per_category_json, {});
  const low = Object.entries(per).filter((e): e is [string, number] => e[1] != null && e[1] <= max).sort((a, b) => a[1] - b[1]).map(([k]) => k);
  return json(c, { low_agreement_categories: low, max_agreement: max, measure: "category-specific agreement", snapshot_id: snap?.snapshot_id ?? null });
});

// ED-AL selection and re-annotation: see reannotation.ts (registered with the Phase 2 routes)

/** Inter-rater reliability between the human coders' independent Phase-1 labels (H1). AI proposals and Phase-2 decisions are not part of it. */
async function irrMatrix(env: Env, projectId: string) {
  const rows = await env.DB.prepare(
    "SELECT item_id, json_group_object(user_id,label) AS labels FROM manual_labels WHERE project_id=? AND phase='normal' GROUP BY item_id HAVING COUNT(*) > 1"
  ).bind(projectId).all<any>();
  return (rows.results ?? []).map((r) => ({ itemId: r.item_id as string, labels: parseJsonSafe<Record<string, string>>(r.labels, {}) }));
}

app.post("/api/projects/:id/irr/calculate", async (c) => {
  const projectId = c.req.param("id");
  const summary = buildIrrSummary(await irrMatrix(c.env, projectId));
  const rowId = uid("irr_");
  await c.env.DB.prepare(
    "INSERT INTO irr_snapshots(snapshot_id,project_id,calculated_at,total_items,overlapping_items,cohens_kappa,fleiss_kappa,krippendorffs_alpha,percent_agreement,per_category_json,rater_pair_json,confusion_matrix_json,triggered_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
  ).bind(
    rowId, projectId, nowIso(), summary.total_items, summary.overlapping_items, summary.cohens_kappa, summary.fleiss_kappa, summary.krippendorffs_alpha,
    summary.percent_agreement, JSON.stringify(summary.per_category), JSON.stringify(summary.pairwise), JSON.stringify(summary.confusion_matrix), "manual"
  ).run();
  await maybeNotifyLowIrr(c.env, projectId, summary.fleiss_kappa);
  return json(c, { snapshot_id: rowId, ...summary });
});

const latestIrr = (env: Env, projectId: string) =>
  env.DB.prepare("SELECT * FROM irr_snapshots WHERE project_id=? ORDER BY calculated_at DESC, rowid DESC LIMIT 1").bind(projectId).first<any>();

app.get("/api/projects/:id/irr/latest", async (c) => json(c, (await latestIrr(c.env, c.req.param("id"))) ?? {}));
app.get("/api/projects/:id/irr/history", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM irr_snapshots WHERE project_id=? ORDER BY calculated_at DESC LIMIT 200").bind(c.req.param("id")).all();
  return json(c, { snapshots: rows.results ?? [] });
});
app.get("/api/projects/:id/irr/per-category", async (c) => {
  const row = await latestIrr(c.env, c.req.param("id"));
  return json(c, { per_category: parseJsonSafe(row?.per_category_json, {}), measure: "category-specific agreement", snapshot_id: row?.snapshot_id ?? null });
});
app.get("/api/projects/:id/irr/pairwise", async (c) => {
  const row = await latestIrr(c.env, c.req.param("id"));
  return json(c, { pairwise: parseJsonSafe(row?.rater_pair_json, {}) });
});
app.get("/api/projects/:id/irr/confusion-matrix", async (c) => {
  const row = await latestIrr(c.env, c.req.param("id"));
  return json(c, { confusion_matrix: parseJsonSafe(row?.confusion_matrix_json, {}), snapshot_id: row?.snapshot_id ?? null });
});
/** Rule-based reading of the latest agreement calculation. No language model is involved, and the response says so. */
app.post("/api/projects/:id/irr/ai-suggest", async (c) => {
  const row = await latestIrr(c.env, c.req.param("id"));
  if (!row) return json(c, { suggestion: "No agreement calculation yet. Calculate agreement first.", source: "rule_based", snapshot_id: null });
  const hints = agreementHints({ per_category: parseJsonSafe(row.per_category_json, {}), confusion_matrix: parseJsonSafe(row.confusion_matrix_json, {}) });
  const suggestion = hints.length ? hints.join("\n") : "Every category reaches at least 60% specific agreement in the latest calculation.";
  return json(c, { suggestion, source: "rule_based", snapshot_id: row.snapshot_id });
});

app.get("/api/projects/:id/conflicts", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM conflicts WHERE project_id=? ORDER BY detected_at DESC").bind(c.req.param("id")).all();
  return json(c, { conflicts: rows.results ?? [] });
});
app.get("/api/projects/:id/conflicts/:conflictId", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM conflicts WHERE project_id=? AND conflict_id=?").bind(c.req.param("id"), c.req.param("conflictId")).first();
  if (!row) return json(c, { error: "conflict_not_found" }, 404);
  return json(c, { conflict: row });
});
app.post("/api/projects/:id/conflicts/detect", async (c) => {
  const projectId = c.req.param("id");
  const rows = await c.env.DB.prepare(
    "SELECT item_id, json_group_object(user_id,label) AS labels, COUNT(DISTINCT label) AS distinct_labels FROM manual_labels WHERE project_id=? AND phase='normal' GROUP BY item_id HAVING COUNT(*) > 1 AND COUNT(DISTINCT label) > 1"
  ).bind(projectId).all<any>();
  const existing = await c.env.DB.prepare("SELECT item_id FROM conflicts WHERE project_id=? AND status!='resolved'").bind(projectId).all<{ item_id: string }>();
  const openItemSet = new Set((existing.results ?? []).map((x) => x.item_id));
  const inserts = (rows.results ?? [])
    .filter((row) => !openItemSet.has(row.item_id))
    .map((row) =>
      c.env.DB.prepare(
        "INSERT INTO conflicts(conflict_id,project_id,item_id,labels_json,status,resolved_label,resolved_by,resolution_note,detected_at,resolved_at) VALUES(?,?,?,?,?,?,?,?,?,?)"
      ).bind(uid("conf_"), projectId, row.item_id, row.labels, "open", null, null, null, nowIso(), null)
    );
  if (inserts.length > 0) await c.env.DB.batch(inserts);
  const created = inserts.length;
  if (created > 0) {
    c.executionCtx.waitUntil(notifyConflictDetected(c.env, projectId, created));
    c.executionCtx.waitUntil(fireProjectWebhooks(c.env, projectId, "conflict.detected", { count: created }));
  }
  return json(c, { created });
});
app.post("/api/projects/:id/conflicts/:conflictId/resolve", async (c) => {
  const body = await readJsonBody<any>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  if (!body.resolved_label) return json(c, { error: "missing_field", field: "resolved_label" }, 400);
  const scheme = await getActiveScheme(c.env, c.req.param("id"));
  if (!(scheme.labels ?? []).some((x: any) => String(x.code) === String(body.resolved_label))) {
    return json(c, { error: "invalid_label", message: "The resolved label must be a code in the project's coding scheme." }, 400);
  }
  const user = getUser(c);
  const [member, conflict] = await Promise.all([
    c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
      .bind(c.req.param("id"), user.userId).first<{ role: string }>(),
    c.env.DB.prepare("SELECT resolved_by FROM conflicts WHERE project_id=? AND conflict_id=?")
      .bind(c.req.param("id"), c.req.param("conflictId")).first<{ resolved_by: string | null }>()
  ]);
  if (!member) return json(c, { error: "forbidden" }, 403);
  if (!conflict) return json(c, { error: "conflict_not_found" }, 404);
  const isPrivileged = member.role === "owner" || member.role === "admin";
  const isDesignatedResolver = conflict?.resolved_by != null && conflict.resolved_by === user.userId;
  const canResolve = isPrivileged || isDesignatedResolver || roleCanResolveConflicts(member.role);
  if (!canResolve) return json(c, { error: "forbidden" }, 403);
  await c.env.DB.prepare("UPDATE conflicts SET status='resolved', resolved_label=?, resolved_by=?, resolution_note=?, resolved_at=? WHERE project_id=? AND conflict_id=?")
    .bind(body.resolved_label, user.userId, body.resolution_note ?? "", nowIso(), c.req.param("id"), c.req.param("conflictId")).run();
  c.executionCtx.waitUntil(appendAudit(c.env, c.req.param("id"), user.userId, "conflict.resolve", "conflict", c.req.param("conflictId"), { label: body.resolved_label }));
  c.executionCtx.waitUntil(fireProjectWebhooks(c.env, c.req.param("id"), "conflict.resolved", { conflict_id: c.req.param("conflictId") }));
  return json(c, { ok: true });
});
app.post("/api/projects/:id/conflicts/:conflictId/reopen", async (c) => {
  const user = getUser(c);
  const [member, conflict] = await Promise.all([
    c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
      .bind(c.req.param("id"), user.userId).first<{ role: string }>(),
    c.env.DB.prepare("SELECT resolved_by FROM conflicts WHERE project_id=? AND conflict_id=?")
      .bind(c.req.param("id"), c.req.param("conflictId")).first<{ resolved_by: string | null }>()
  ]);
  if (!member) return json(c, { error: "forbidden" }, 403);
  if (!conflict) return json(c, { error: "conflict_not_found" }, 404);
  const isPrivileged = member.role === "owner" || member.role === "admin";
  const isDesignatedResolver = conflict?.resolved_by != null && conflict.resolved_by === user.userId;
  const canReopen = isPrivileged || isDesignatedResolver || roleCanResolveConflicts(member.role);
  if (!canReopen) return json(c, { error: "forbidden" }, 403);
  await c.env.DB.prepare("UPDATE conflicts SET status='open', resolved_label=NULL, resolved_by=NULL, resolution_note=NULL, resolved_at=NULL WHERE project_id=? AND conflict_id=?")
    .bind(c.req.param("id"), c.req.param("conflictId")).run();
  return json(c, { ok: true });
});

app.get("/api/projects/:id/messages", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM messages WHERE project_id=? ORDER BY created_at DESC LIMIT 200").bind(c.req.param("id")).all();
  return json(c, { messages: rows.results ?? [] });
});
app.get("/api/projects/:id/messages/item/:itemId", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM messages WHERE project_id=? AND item_id=? ORDER BY created_at DESC LIMIT 200").bind(c.req.param("id"), c.req.param("itemId")).all();
  return json(c, { messages: rows.results ?? [] });
});
app.get("/api/projects/:id/messages/conflict/:conflictId", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM messages WHERE project_id=? AND conflict_id=? ORDER BY created_at DESC LIMIT 200").bind(c.req.param("id"), c.req.param("conflictId")).all();
  return json(c, { messages: rows.results ?? [] });
});
app.post("/api/projects/:id/messages", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const body = await readJsonBody<any>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const messageId = uid("msg_");
  const content = String(body.content ?? "");
  if (!content.trim()) return json(c, { error: "missing_field", field: "content" }, 400);
  // "system" and "suggestion" are rendered as application output, so users may not post them.
  if (body.message_type != null && !["chat", "note"].includes(body.message_type)) return json(c, { error: "invalid_message_type" }, 400);
  await c.env.DB.prepare(
    "INSERT INTO messages(message_id,project_id,item_id,conflict_id,user_id,content,message_type,created_at,parent_message_id) VALUES(?,?,?,?,?,?,?,?,?)"
  ).bind(
    messageId,
    projectId,
    body.item_id ?? null,
    body.conflict_id ?? null,
    user.userId,
    content,
    body.message_type ?? "chat",
    nowIso(),
    body.parent_message_id ?? null
  ).run();
  const mentionRe = /@([\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/g;
  const mentionedEmails = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = mentionRe.exec(content)) !== null) mentionedEmails.add(m[1].toLowerCase());
  if (mentionedEmails.size > 0) {
    const rows = await c.env.DB.prepare(
      "SELECT u.user_id, u.email FROM project_members pm INNER JOIN users u ON u.user_id=pm.user_id WHERE pm.project_id=?"
    ).bind(projectId).all<{ user_id: string; email: string }>();
    const byEmail = new Map((rows.results ?? []).map((r) => [r.email.toLowerCase(), r.user_id]));
    c.executionCtx.waitUntil(
      Promise.all(
        [...mentionedEmails].map((em) => {
          const uidM = byEmail.get(em);
          if (!uidM || uidM === user.userId) return Promise.resolve();
          return createNotification(c.env, {
            projectId,
            userId: uidM,
            type: "mention",
            title: "You were mentioned",
            body: content.slice(0, 120),
            meta: { message_id: messageId, item_id: body.item_id ?? null }
          });
        })
      )
    );
  }
  const hubId = c.env.CHAT_HUB.idFromName(projectId);
  const msgPayload = JSON.stringify({ message_id: messageId, user_id: user.userId, content, message_type: body.message_type ?? "chat", created_at: nowIso(), item_id: body.item_id ?? null, parent_message_id: body.parent_message_id ?? null });
  c.executionCtx.waitUntil(c.env.CHAT_HUB.get(hubId).fetch("https://chat.internal/broadcast", { method: "POST", body: msgPayload }));
  if (body.message_type !== "system" && body.message_type !== "suggestion") {
    c.executionCtx.waitUntil(notifyNewMessage(c.env, projectId, user.userId, body.message_type === "note" ? "note" : "chat", content, body.item_id));
  }
  return json(c, { ok: true, message_id: messageId });
});
app.get("/api/projects/:id/messages/stream", async (c) => {
  const id = c.env.CHAT_HUB.idFromName(c.req.param("id"));
  return c.env.CHAT_HUB.get(id).fetch("https://chat.internal/ws", c.req.raw);
});

app.get("/api/projects/:id/notifications", async (c) => {
  const user = getUser(c);
  const rows = await c.env.DB.prepare("SELECT * FROM notifications WHERE project_id=? AND user_id=? ORDER BY created_at DESC LIMIT 200").bind(c.req.param("id"), user.userId).all();
  return json(c, { notifications: rows.results ?? [] });
});
app.post("/api/projects/:id/notifications/read", async (c) => {
  const user = getUser(c);
  const body = await readJsonBody<any>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const ids: string[] = Array.isArray(body.ids) ? body.ids : [];
  if (ids.length === 0) {
    await c.env.DB.prepare("UPDATE notifications SET is_read=1 WHERE project_id=? AND user_id=?").bind(c.req.param("id"), user.userId).run();
  } else {
    await c.env.DB.batch(ids.map((id) =>
      c.env.DB.prepare("UPDATE notifications SET is_read=1 WHERE notification_id=? AND user_id=?").bind(id, user.userId)
    ));
  }
  return json(c, { ok: true });
});
app.get("/api/projects/:id/notifications/stream", async (c) => {
  const id = c.env.STATS_HUB.idFromName(`notifications:${c.req.param("id")}`);
  return c.env.STATS_HUB.get(id).fetch("https://stats.internal/ws", c.req.raw);
});

app.get("/api/projects/:id/stats/overview", async (c) => {
  const projectId = c.req.param("id");
  const [items, labels, conflicts, dist] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM data_items WHERE project_id=?").bind(projectId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM manual_labels WHERE project_id=?").bind(projectId).first<any>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM conflicts WHERE project_id=? AND status='open'").bind(projectId).first<any>(),
    c.env.DB.prepare("SELECT label, COUNT(*) AS cnt FROM manual_labels WHERE project_id=? GROUP BY label").bind(projectId).all<any>()
  ]);
  return json(c, {
    total_items: Number(items?.n ?? 0),
    total_labels: Number(labels?.n ?? 0),
    open_conflicts: Number(conflicts?.n ?? 0),
    labels: (dist.results ?? []).map((x) => x.label),
    values: (dist.results ?? []).map((x) => Number(x.cnt ?? 0))
  });
});
app.get("/api/projects/:id/stats/per-member", async (c) => {
  const rows = await c.env.DB.prepare("SELECT user_id, COUNT(*) AS labeled FROM manual_labels WHERE project_id=? GROUP BY user_id").bind(c.req.param("id")).all();
  return json(c, { members: rows.results ?? [] });
});
app.get("/api/projects/:id/stats/label-distribution", async (c) => {
  const rows = await c.env.DB.prepare("SELECT label, COUNT(*) AS cnt FROM manual_labels WHERE project_id=? GROUP BY label").bind(c.req.param("id")).all();
  return json(c, { distribution: rows.results ?? [] });
});
app.get("/api/projects/:id/stats/time-analysis", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT user_id, AVG(active_ms) AS avg_active_ms, AVG(idle_ms) AS avg_idle_ms FROM label_attempts WHERE project_id=? GROUP BY user_id"
  ).bind(c.req.param("id")).all();
  return json(c, { time: rows.results ?? [] });
});

// ── Survey ─────────────────────────────────────────────────────────────────
app.get("/api/projects/:id/survey/my", async (c) => {
  const user = getUser(c);
  const row = await c.env.DB.prepare("SELECT * FROM survey_responses WHERE project_id=? AND user_id=?")
    .bind(c.req.param("id"), user.userId).first<any>();
  return json(c, { response: row ?? null });
});

app.post("/api/projects/:id/survey/submit", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const body = await readJsonBody<any>(c);
  if (!body) return json(c, { error: "invalid_json" }, 400);
  const responseId = uid("resp_");
  await c.env.DB.prepare(
    "INSERT INTO survey_responses(response_id,project_id,user_id,likert_json,mc_answer,open_q1,open_q2,open_q3,submitted_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,user_id) DO UPDATE SET likert_json=excluded.likert_json, mc_answer=excluded.mc_answer, open_q1=excluded.open_q1, open_q2=excluded.open_q2, open_q3=excluded.open_q3, submitted_at=excluded.submitted_at"
  ).bind(responseId, projectId, user.userId, JSON.stringify(body.likert ?? {}), body.mc_answer ?? null, body.open_q1 ?? "", body.open_q2 ?? "", body.open_q3 ?? "", nowIso()).run();
  return json(c, { ok: true });
});

app.get("/api/projects/:id/survey/all", async (c) => {
  const user = getUser(c);
  const member = await c.env.DB.prepare("SELECT role FROM project_members WHERE project_id=? AND user_id=?")
    .bind(c.req.param("id"), user.userId).first<{ role: string }>();
  if (!member || (member.role !== "owner" && member.role !== "admin")) {
    return json(c, { error: "forbidden" }, 403);
  }
  const rows = await c.env.DB.prepare("SELECT * FROM survey_responses WHERE project_id=? ORDER BY submitted_at DESC")
    .bind(c.req.param("id")).all();
  return json(c, { responses: rows.results ?? [] });
});

// ── Visualization Stats ─────────────────────────────────────────────────────
app.get("/api/projects/:id/viz/stats", async (c) => {
  const projectId = c.req.param("id");
  const user = getUser(c);
  const [manualDist, llmDist, manualTime, llmTime, diffRows] = await Promise.all([
    c.env.DB.prepare(
      "SELECT label, COUNT(*) AS cnt FROM manual_labels WHERE project_id=? AND user_id=? GROUP BY label"
    ).bind(projectId, user.userId).all<any>(),
    c.env.DB.prepare(
      "SELECT proposed_label AS label, COUNT(*) AS cnt FROM h2_decisions WHERE project_id=? AND user_id=? GROUP BY proposed_label"
    ).bind(projectId, user.userId).all<any>(),
    c.env.DB.prepare(
      "SELECT AVG(active_ms) AS avg_ms FROM label_attempts WHERE project_id=? AND user_id=? AND task='manual' AND is_valid=1"
    ).bind(projectId, user.userId).first<any>(),
    c.env.DB.prepare(
      "SELECT AVG(active_ms) AS avg_ms FROM label_attempts WHERE project_id=? AND user_id=? AND task='llm' AND is_valid=1"
    ).bind(projectId, user.userId).first<any>(),
    c.env.DB.prepare(
      "SELECT ml.item_id, ml.label AS manual_label, d.proposed_label AS llm_label, di.content_text AS text FROM manual_labels ml JOIN h2_decisions d ON d.project_id=ml.project_id AND d.user_id=ml.user_id AND d.item_id=ml.item_id LEFT JOIN data_items di ON di.project_id=ml.project_id AND di.item_id=ml.item_id WHERE ml.project_id=? AND ml.user_id=? ORDER BY di.ordering LIMIT 200"
    ).bind(projectId, user.userId).all<any>()
  ]);

  const manualDistMap: Record<string, number> = {};
  for (const r of manualDist.results ?? []) manualDistMap[r.label] = Number(r.cnt ?? 0);
  const llmDistMap: Record<string, number> = {};
  for (const r of llmDist.results ?? []) if (r.label) llmDistMap[r.label] = Number(r.cnt ?? 0);

  const totalManual = Number(manualTime?.avg_ms ?? 0);
  const totalLlm = Number(llmTime?.avg_ms ?? 0);

  return json(c, {
    label_distribution: { manual: manualDistMap, llm: llmDistMap },
    time_comparison: {
      manual_avg_ms: Math.round(totalManual),
      llm_avg_ms: Math.round(totalLlm),
      saved_pct: totalManual > 0 && totalLlm > 0 ? Math.round((1 - totalLlm / totalManual) * 100) : null
    },
    label_diff: (diffRows.results ?? []).map((r) => ({
      item_id: r.item_id,
      text: (r.text ?? "").slice(0, 200),
      manual_label: r.manual_label,
      llm_label: r.llm_label,
      diff: r.manual_label !== r.llm_label
    })).filter((r) => r.llm_label != null),
    total_items: (manualDist.results ?? []).reduce((s, r) => s + Number(r.cnt ?? 0), 0)
  });
});

app.get("/api/projects/:id/viz/llm-confidence", async (c) => {
  const projectId = c.req.param("id");
  const role = await getMemberRole(c.env, projectId, getUser(c).userId);
  if (role !== "owner" && role !== "admin") return json(c, { error: "forbidden_role" }, 403);
  // Model SELF-REPORTED confidence (not calibrated), only where the model supplied one.
  const rows = await c.env.DB.prepare(
    `SELECT p.item_id, p.proposed_label AS effective_label, p.proposed_label AS predicted_label, p.self_reported_confidence AS confidence, di.content_text AS text
     FROM ai_proposals p LEFT JOIN data_items di ON di.project_id=p.project_id AND di.item_id=p.item_id
     WHERE p.project_id=? AND p.status='valid' AND p.self_reported_confidence IS NOT NULL ORDER BY p.self_reported_confidence ASC LIMIT 800`
  ).bind(projectId).all<any>();
  return json(c, { points: rows.results ?? [], note: "Model self-reported confidence; not a calibrated probability." });
});

// ── Export ──────────────────────────────────────────────────────────────────
app.get("/api/projects/:id/export", async (c) => {
  const projectId = c.req.param("id");
  const format = c.req.query("format") ?? "json";
  const limit = parseLimit(c.req.query("limit"), 1000, 5000);
  const cursor = Number(c.req.query("cursor") ?? 0);
  const [projects, members, dataItems, manualLabels, llmLabels, conflicts, irr, messages, attempts] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM projects WHERE project_id=?").bind(projectId).all(),
    c.env.DB.prepare("SELECT * FROM project_members WHERE project_id=?").bind(projectId).all(),
    c.env.DB.prepare("SELECT rowid,* FROM data_items WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?").bind(projectId, cursor, limit).all(),
    c.env.DB.prepare("SELECT rowid,* FROM manual_labels WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?").bind(projectId, cursor, limit).all(),
    c.env.DB.prepare("SELECT rowid,* FROM llm_labels WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?").bind(projectId, cursor, limit).all(),
    c.env.DB.prepare("SELECT rowid,* FROM conflicts WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?").bind(projectId, cursor, limit).all(),
    c.env.DB.prepare("SELECT rowid,* FROM irr_snapshots WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?").bind(projectId, cursor, limit).all(),
    c.env.DB.prepare("SELECT rowid,* FROM messages WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?").bind(projectId, cursor, limit).all(),
    c.env.DB.prepare("SELECT rowid,* FROM label_attempts WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT ?").bind(projectId, cursor, limit).all()
  ]);
  const dataItemsRows = (dataItems.results ?? []) as Array<any>;
  const manualLabelsRows = (manualLabels.results ?? []) as Array<any>;
  const llmLabelsRows = (llmLabels.results ?? []) as Array<any>;
  const conflictsRows = (conflicts.results ?? []) as Array<any>;
  const irrRows = (irr.results ?? []) as Array<any>;
  const messagesRows = (messages.results ?? []) as Array<any>;
  const attemptsRows = (attempts.results ?? []) as Array<any>;
  const paging = computePagingFromRows(cursor, limit, [
    dataItemsRows,
    manualLabelsRows,
    llmLabelsRows,
    conflictsRows,
    irrRows,
    messagesRows,
    attemptsRows
  ]);
  const payload = {
    projects: projects.results ?? [],
    members: members.results ?? [],
    data_items: dataItemsRows.map(({ rowid, ...r }) => r),
    manual_labels: manualLabelsRows.map(({ rowid, ...r }) => r),
    llm_labels: llmLabelsRows.map(({ rowid, ...r }) => r),
    conflicts: conflictsRows.map(({ rowid, ...r }) => r),
    irr: irrRows.map(({ rowid, ...r }) => r),
    messages: messagesRows.map(({ rowid, ...r }) => r),
    attempts: attemptsRows.map(({ rowid, ...r }) => r),
    ai_proposals: ((await c.env.DB.prepare("SELECT * FROM ai_proposals WHERE project_id=? ORDER BY created_at, rowid").bind(projectId).all()).results ?? []),
    h2_decisions: ((await c.env.DB.prepare("SELECT * FROM h2_decisions WHERE project_id=? ORDER BY created_at, rowid").bind(projectId).all()).results ?? []),
    paging: { cursor, limit, next_cursor: paging.nextCursor, has_more: paging.hasMore }
  };
  if (format === "json") return json(c, payload);
  if (format === "xlsx") {
    return json(c, { error: "unsupported_export_format", message: "Excel (.xlsx) export is not implemented. Use format=csv (UTF-8, opens in Excel) or the provenance export." }, 400);
  }
  if (format === "csv") {
    // Flat label-centric CSV (H1 manual labels only; AI and H2 live in /export/provenance). Formula-safe.
    const itemMap = new Map<string, string>(dataItemsRows.map(({ item_id, content_text }: any) => [item_id, content_text ?? ""]));
    const headers = ["label_kind", "item_id", "user_id", "phase", "label", "llm_mode", "created_at", "item_text"];
    const rows: string[] = [headers.join(",")];
    for (const r of manualLabelsRows as any[]) {
      rows.push(["manual", r.item_id, r.user_id, r.phase, r.label, "", r.created_at, itemMap.get(r.item_id) ?? ""].map(csvCell).join(","));
    }
    return new Response("\ufeff" + rows.join("\r\n") + "\r\n", {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${projectId}-labels.csv"`
      }
    });
  }
  if (format === "jsonl" || format === "jsonlines") {
    const strip = (r: any) => {
      const { rowid: _r, ...rest } = r;
      return rest;
    };
    const lines = [
      ...manualLabelsRows.map((r: any) => JSON.stringify({ type: "manual_label", ...strip(r) })),
      ...llmLabelsRows.map((r: any) => JSON.stringify({ type: "llm_label", ...strip(r) }))
    ].join("\n");
    return new Response(lines, {
      headers: {
        "content-type": "application/x-ndjson; charset=utf-8",
        "content-disposition": `attachment; filename="${projectId}.jsonl"`
      }
    });
  }
  if (format === "refi-qda") {
    const scheme = await getActiveScheme(c.env, projectId);
    const codes = (scheme.labels ?? []) as Array<{ code: string; description?: string; parent_code?: string }>;
    const xml = buildRefiQdaXml(
      String((projects.results?.[0] as any)?.name ?? projectId),
      projectId,
      dataItemsRows.map(({ rowid: _r, ...di }: any) => ({ item_id: di.item_id, content_text: di.content_text })),
      manualLabelsRows.map(({ rowid: _r, ...ml }: any) => ({
        item_id: ml.item_id,
        user_id: ml.user_id,
        label: ml.label
      })),
      codes
    );
    return new Response(xml, {
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "content-disposition": `attachment; filename="${projectId}-refi.xml"`
      }
    });
  }
  if (format === "parquet" || format === "parquet-zstd") {
    const strip = (r: any) => {
      const { rowid: _rowid, ...rest } = r;
      return rest;
    };
    const labelRows = [
      ...manualLabelsRows.map((r: any) => normalizeExportRow({ label_kind: "manual", ...strip(r) })),
      ...llmLabelsRows.map((r: any) => normalizeExportRow({ label_kind: "llm", ...strip(r) }))
    ];
    const comp =
      format === "parquet-zstd" || c.req.query("compression") === "zstd" ? "zstd" : "snappy";
    const { buildLabelsParquetBytes } = await import("./parquetExport");
    const bytes = buildLabelsParquetBytes(labelRows, comp);
    return new Response(bytes as unknown as BodyInit, {
      headers: {
        "content-type": "application/vnd.apache.parquet",
        "content-disposition": `attachment; filename="${projectId}-labels.parquet"`
      }
    });
  }
  if (format === "arrow" || format === "ipc") {
    const strip = (r: any) => {
      const { rowid: _rowid, ...rest } = r;
      return rest;
    };
    const labelRows = [
      ...manualLabelsRows.map((r: any) => normalizeExportRow({ label_kind: "manual", ...strip(r) })),
      ...llmLabelsRows.map((r: any) => normalizeExportRow({ label_kind: "llm", ...strip(r) }))
    ];
    const { buildLabelsArrowIpcBytes } = await import("./parquetExport");
    const bytes = buildLabelsArrowIpcBytes(labelRows);
    return new Response(bytes as unknown as BodyInit, {
      headers: {
        "content-type": "application/vnd.apache.arrow.stream",
        "content-disposition": `attachment; filename="${projectId}-labels.arrow"`
      }
    });
  }
  const text = JSON.stringify(payload, null, 2);
  return new Response(text, { headers: { "content-type": "application/json", "content-disposition": `attachment; filename="${projectId}.${format}"` } });
});

export { StatsHub, QwenRateLimiter, AlRunner, ChatHub };
export const __test_helpers = { parseLimit, requireFields, validateLabelingSubmission, computePagingFromRows, consumeCustomPromptQuota };

export default {
  fetch: app.fetch.bind(app),
  async scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext) {
    try {
      const r = await backupAllD1TablesToR2(env);
      console.log("d1 backup ok", r.prefix, "tables=", r.tableCount, "cron=", event.cron ?? "");
    } catch (e) {
      console.error("scheduled backup", e);
    }
  }
};
