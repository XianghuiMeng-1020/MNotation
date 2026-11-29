// V2 backend: new multi-project API
const V2_ORIGIN = "https://mnotation-api.xmeng19.workers.dev";
// V1 backend: original sentence-labeling API (used by /user/* and /admin/* V1 flows)
const V1_ORIGIN = "https://sentence-labeling-api.xmeng19.workers.dev";

// Paths that belong to the V2 backend; everything else is V1
const V2_PREFIXES = ["/api/auth/", "/api/projects/", "/api/llm/ping"];
const V2_EXACT = new Set(["/api/health", "/api/projects"]);

function isV2(pathname: string): boolean {
  if (V2_EXACT.has(pathname)) return true;
  return V2_PREFIXES.some((p) => pathname.startsWith(p));
}

export const onRequest: PagesFunction = async (ctx) => {
  const url = new URL(ctx.request.url);
  const origin = isV2(url.pathname) ? V2_ORIGIN : V1_ORIGIN;
  const target = new URL(`${url.pathname}${url.search}`, origin);

  const headers = new Headers(ctx.request.headers);
  headers.set("Host", new URL(origin).host);

  const init: RequestInit = {
    method: ctx.request.method,
    headers,
    redirect: "manual",
  };
  if (ctx.request.method !== "GET" && ctx.request.method !== "HEAD") {
    init.body = ctx.request.body;
    // @ts-expect-error duplex needed for streaming body
    init.duplex = "half";
  }

  return fetch(target.toString(), init);
};
