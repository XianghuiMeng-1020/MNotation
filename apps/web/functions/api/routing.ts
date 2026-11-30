/**
 * Decides which backend a Pages Function request is allowed to reach.
 * Missing or contradictory configuration fails closed: nothing is fetched, and staging never falls back to production.
 * Loopback http is accepted so tests can point at a local mock. Every other origin must be https.
 */
export const PRODUCTION_V2_HOST = "mnotation-api.xmeng19.workers.dev";
export const PRODUCTION_V1_HOST = "sentence-labeling-api.xmeng19.workers.dev";

export type ProxyEnv = { APP_ENV?: string; V2_API_ORIGIN?: string; V1_API_ORIGIN?: string };
export type RouteDecision = { ok: true; origin: string } | { ok: false; status: number; error: string };

const V2_PREFIXES = ["/api/auth/", "/api/projects/", "/api/llm/ping", "/api/operator/"];
const V2_EXACT = new Set(["/api/health", "/api/projects"]);

export function isV2Api(pathname: string): boolean {
  if (V2_EXACT.has(pathname)) return true;
  return V2_PREFIXES.some((p) => pathname.startsWith(p));
}

function parseOrigin(origin: string | undefined): URL | null {
  if (!origin) return null;
  let url: URL;
  try { url = new URL(origin); } catch { return null; }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url;
  return null;
}

export function resolveUpstream(env: ProxyEnv, pathname: string): RouteDecision {
  if (env.APP_ENV !== "production" && env.APP_ENV !== "staging") return { ok: false, status: 503, error: "api_unconfigured" };
  const v2 = parseOrigin(env.V2_API_ORIGIN);
  if (!v2) return { ok: false, status: 503, error: "api_unconfigured" };
  const v2origin = env.V2_API_ORIGIN!.replace(/\/$/, "");
  if (env.APP_ENV === "staging") {
    if (v2.host === PRODUCTION_V2_HOST || v2.host === PRODUCTION_V1_HOST) return { ok: false, status: 503, error: "staging_points_at_production" };
    if (!isV2Api(pathname)) return { ok: false, status: 410, error: "v1_disabled" };
    return { ok: true, origin: v2origin };
  }
  if (v2.host !== PRODUCTION_V2_HOST) return { ok: false, status: 503, error: "production_origin_mismatch" };
  if (!isV2Api(pathname)) {
    const v1 = parseOrigin(env.V1_API_ORIGIN);
    if (!v1 || v1.host !== PRODUCTION_V1_HOST) return { ok: false, status: 410, error: "v1_unconfigured" };
    return { ok: true, origin: env.V1_API_ORIGIN!.replace(/\/$/, "") };
  }
  return { ok: true, origin: v2origin };
}

export async function proxyRequest(request: Request, env: ProxyEnv, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  const decision = resolveUpstream(env, url.pathname);
  if (!decision.ok) {
    return new Response(JSON.stringify({ error: decision.error }), { status: decision.status, headers: { "content-type": "application/json" } });
  }
  const target = new URL(`${url.pathname}${url.search}`, decision.origin);
  const headers = new Headers(request.headers);
  headers.set("host", new URL(decision.origin).host);
  const init: RequestInit = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    (init as RequestInit & { duplex?: string }).duplex = "half";
  }
  return fetchImpl(target.toString(), init);
}
