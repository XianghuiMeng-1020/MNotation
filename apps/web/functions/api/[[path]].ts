import { proxyRequest, type ProxyEnv } from "./routing";

type Env = ProxyEnv;

/**
 * Same-origin /api proxy. The origin comes only from the Pages environment (APP_ENV, V2_API_ORIGIN, V1_API_ORIGIN).
 * There is no hardcoded production fallback: an unconfigured or mismatched environment answers 503/410 and does not call any backend.
 */
export const onRequest: PagesFunction<Env> = (ctx) => proxyRequest(ctx.request, ctx.env);
