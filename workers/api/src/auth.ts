import type { Context, MiddlewareHandler } from "hono";
import type { Env, UserIdentity } from "./types";
import { json, nowIso } from "./utils";

type Jwk = JsonWebKey & { kid?: string };
let accessKeys: { url: string; at: number; keys: Jwk[] } | null = null;
const ACCESS_KEYS_TTL_MS = 10 * 60_000;

async function accessSigningKeys(certsUrl: string, refresh: boolean): Promise<Jwk[]> {
  if (!refresh && accessKeys && accessKeys.url === certsUrl && Date.now() - accessKeys.at < ACCESS_KEYS_TTL_MS) return accessKeys.keys;
  const res = await fetch(certsUrl);
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as { keys?: Jwk[] } | null;
  accessKeys = { url: certsUrl, at: Date.now(), keys: Array.isArray(body?.keys) ? body!.keys : [] };
  return accessKeys.keys;
}

/**
 * A Cloudflare Access assertion is trusted only when Access is configured for this deployment (team domain + audience)
 * and the token is an RS256 JWT signed by one of the team's published keys, for this audience, issued by this team and not expired.
 * Anything else is ignored, so the header cannot be used to assert an identity directly against the Worker.
 */
export async function verifyAccessJwt(token: string, env: Pick<Env, "CF_ACCESS_TEAM_DOMAIN" | "CF_ACCESS_AUD">, now = Date.now()): Promise<Record<string, any> | null> {
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
    if (header?.alg !== "RS256" || typeof header.kid !== "string") return null;
    const issuer = `https://${env.CF_ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
    if (payload?.iss !== issuer) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.CF_ACCESS_AUD)) return null;
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= now) return null;
    if (typeof payload.nbf === "number" && payload.nbf * 1000 > now + 60_000) return null;
    const certsUrl = `${issuer}/cdn-cgi/access/certs`;
    let jwk = (await accessSigningKeys(certsUrl, false)).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await accessSigningKeys(certsUrl, true)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromBase64Url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    return ok ? payload : null;
  } catch {
    return null;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((input.length + 3) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signPayload(payloadB64: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  return toBase64Url(new Uint8Array(sig));
}

type CookieSessionPayload = {
  email: string;
  name?: string;
  userId?: string;
  iat?: number;
  /** users.password_set_at when the session was issued; a session is only valid while it still matches */
  pv?: string;
};

// ---------- account passwords (PBKDF2-SHA256, WebCrypto; Workers cap PBKDF2 at 100 000 iterations) ----------
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 256;
const PBKDF2_MAX_ITERATIONS = 100_000;
const PBKDF2_MIN_ITERATIONS = 10_000;

export function passwordIterations(env: Pick<Env, "PASSWORD_HASH_ITERATIONS">): number {
  const n = Number(env.PASSWORD_HASH_ITERATIONS ?? PBKDF2_MAX_ITERATIONS);
  return Number.isFinite(n) ? Math.min(PBKDF2_MAX_ITERATIONS, Math.max(PBKDF2_MIN_ITERATIONS, Math.floor(n))) : PBKDF2_MAX_ITERATIONS;
}

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** `pbkdf2-sha256$<iterations>$<salt>$<hash>` (base64url); the iteration count travels with the hash. */
export async function hashPassword(password: string, iterations = PBKDF2_MAX_ITERATIONS): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${iterations}$${toBase64Url(salt)}$${toBase64Url(await pbkdf2(password, salt, iterations))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split("$");
  const iterations = Number(iter);
  if (scheme !== "pbkdf2-sha256" || !Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_MAX_ITERATIONS || !salt || !hash) return false;
  return timingSafeEqual(toBase64Url(await pbkdf2(password, fromBase64Url(salt), iterations)), hash);
}

export async function parseSessionCookieValue(rawValue: string, env: Pick<Env, "AUTH_COOKIE_SECRET">): Promise<(UserIdentity & { pv?: string }) | null> {
  try {
    const decoded = decodeURIComponent(rawValue);
    const secret = env.AUTH_COOKIE_SECRET;
    // without a secret no cookie can be verified, so none is accepted (unsigned cookies would let anyone assert an identity)
    if (decoded.includes(".") && secret) {
      const [payloadB64, sigB64] = decoded.split(".", 2);
      const expectedSig = await signPayload(payloadB64, secret);
      if (!timingSafeEqual(sigB64 ?? "", expectedSig)) return null;
      const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as CookieSessionPayload;
      if (!payload.email) return null;
      return {
        userId: payload.userId ?? payload.email,
        email: payload.email,
        displayName: payload.name ?? payload.email.split("@")[0],
        pv: payload.pv
      };
    }
  } catch {
    return null;
  }
  return null;
}

export async function createSessionCookieValue(payload: CookieSessionPayload, env: Env): Promise<string> {
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify({ ...payload, iat: Date.now() })));
  const secret = env.AUTH_COOKIE_SECRET;
  if (!secret) throw new Error("auth_cookie_secret_not_configured");
  const sigB64 = await signPayload(payloadB64, secret);
  return encodeURIComponent(`${payloadB64}.${sigB64}`);
}

async function parseCookieIdentity(c: Context<{ Bindings: Env }>): Promise<UserIdentity | null> {
  const cookie = c.req.header("Cookie") ?? "";
  const match = cookie.match(/mnotation_user=([^;]+)/);
  if (!match) return null;
  const session = await parseSessionCookieValue(match[1], c.env);
  if (!session) return null;
  // sessions are bound to the account's current password: none exists for accounts without one (e.g. sessions issued
  // before passwords were introduced), and setting a new password ends all earlier sessions
  const row = await c.env.DB.prepare("SELECT password_hash, password_set_at FROM users WHERE email=? LIMIT 1")
    .bind(session.email)
    .first<{ password_hash: string | null; password_set_at: string | null }>();
  if (!row?.password_hash || !session.pv || row.password_set_at !== session.pv) return null;
  const { pv: _pv, ...identity } = session;
  return identity;
}

async function extractIdentity(c: Context<{ Bindings: Env }>): Promise<UserIdentity | null> {
  // 1) Cloudflare Access JWT (only when Access is configured and the signature verifies)
  const jwt = c.req.header("Cf-Access-Jwt-Assertion");
  if (jwt) {
    const payload = await verifyAccessJwt(jwt, c.env);
    if (payload?.email) {
      const email = String(payload.email);
      return {
        userId: String(payload.sub ?? email),
        email,
        displayName: String(payload.name ?? email.split("@")[0] ?? "user"),
      };
    }
  }

  // 2) Header-based auth for local/dev only (disabled by default)
  const emailHeader = c.req.header("X-User-Email");
  if (emailHeader && c.env.ALLOW_HEADER_AUTH === "true") {
    return {
      userId: emailHeader,
      email: emailHeader,
      displayName: emailHeader.split("@")[0],
    };
  }

  // 3) Signed cookie-based session (set by /api/auth/login)
  return parseCookieIdentity(c);
}

export const requireAuth: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const identity = await extractIdentity(c);
  if (!identity) return json(c, { error: "unauthorized" }, 401);

  const existing = await c.env.DB.prepare("SELECT user_id FROM users WHERE email=? LIMIT 1")
    .bind(identity.email)
    .first<{ user_id: string }>();
  const resolvedUser: UserIdentity = {
    ...identity,
    userId: existing?.user_id ?? identity.userId
  };

  (c as any).set("user", resolvedUser);
  await c.env.DB.prepare(
    "INSERT INTO users(user_id, email, display_name, created_at, last_active_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET display_name=CASE WHEN COALESCE(users.display_name,'')='' THEN excluded.display_name ELSE users.display_name END, last_active_at=excluded.last_active_at"
  ).bind(resolvedUser.userId, resolvedUser.email, resolvedUser.displayName, nowIso(), nowIso()).run();
  await next();
};

/**
 * Cross-site request forgery guard for state-changing requests. Over https the session cookie is `SameSite=None`, so a
 * foreign page could otherwise make the browser send it with a form post or a `no-cors` fetch. Browsers always send
 * `Origin` on such requests; a request is refused when that origin is neither allowed nor the API's own host, and when its
 * body type is one a form can produce (the API only reads JSON, which needs a CORS preflight cross-site).
 * Returns null when the request may proceed.
 */
export function crossSiteRefusal(
  req: { method: string; url: string; origin?: string | null; host?: string | null; contentType?: string | null },
  allowedOrigins: Set<string>
): { status: 403 | 415; error: string } | null {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) return null;
  const type = (req.contentType ?? "").split(";")[0].trim().toLowerCase();
  if (["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"].includes(type)) return { status: 415, error: "unsupported_content_type" };
  if (!req.origin) return null;
  if (allowedOrigins.has(req.origin)) return null;
  let originHost = "";
  try { originHost = new URL(req.origin).host; } catch { /* "null" or malformed */ }
  if (originHost && (originHost === new URL(req.url).host || originHost === req.host)) return null;
  return { status: 403, error: "forbidden_origin" };
}

export function getUser(c: Context): UserIdentity {
  return (c as any).get("user");
}
