import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PRODUCTION_V1_HOST, PRODUCTION_V2_HOST, proxyRequest, resolveUpstream } from "../../../../apps/web/functions/api/routing";

const root = resolve(__dirname, "../../../..");

function listen(tag: string): Promise<{ server: Server; port: number; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ env: tag, path: req.url, bytes: Buffer.concat(chunks).length }));
    });
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    done({ server, port: typeof addr === "object" && addr ? addr.port : 0, hits });
  }));
}

const neverFetch: typeof fetch = async () => { throw new Error("fetch must not be called"); };

describe("staging and production routing", () => {
  it("binds staging and production to different D1 databases and different R2 buckets, and staging does not allow production origins", () => {
    const toml = readFileSync(resolve(root, "wrangler.toml"), "utf8");
    const staging = toml.slice(toml.indexOf("[env.staging"));
    expect(toml).toMatch(/bucket_name = "mnotation-uploads"/);
    expect(staging).toMatch(/bucket_name = "mnotation-uploads-staging"/);
    expect(staging).not.toMatch(/bucket_name = "mnotation-uploads"/);
    expect(toml).toMatch(/database_name = "mnotation_db"/);
    expect(staging).toMatch(/database_name = "mnotation_db_staging"/);
    expect(staging).not.toMatch(/https:\/\/mnotation\.pages\.dev/);
    expect(staging).not.toMatch(/mnotation\.xyz/);
    expect(staging).toMatch(/https:\/\/staging\.mnotation\.pages\.dev/);
  });

  it("sends staging reads, writes, uploads and exports only to the staging backend", async () => {
    const staging = await listen("staging");
    const production = await listen("production");
    const env = { APP_ENV: "staging", V2_API_ORIGIN: `http://127.0.0.1:${staging.port}` };
    const paths = [
      ["POST", "/api/projects", "{\"name\":\"s\"}"],
      ["POST", "/api/projects/prj/datasets/upload", "{\"filename\":\"a.csv\"}"],
      ["POST", "/api/projects/prj/labeling/submit", "{\"label\":\"A\"}"],
      ["GET", "/api/projects/prj/export/provenance", ""]
    ] as const;
    try {
      for (const [method, path, body] of paths) {
        const res = await proxyRequest(new Request(`https://staging.mnotation.pages.dev${path}`, { method, body: body || undefined }), env);
        const json = await res.json() as { env: string; path: string };
        expect(res.status, path).toBe(200);
        expect(json.env, path).toBe("staging");
        expect(json.path, path).toBe(path);
      }
      expect(production.hits).toEqual([]);
      expect(staging.hits.map((h) => h.split(" ")[1])).toEqual(paths.map((p) => p[1]));
    } finally {
      staging.server.close();
      production.server.close();
    }
  });

  it("fails closed: missing config, a staging origin that is production, and the historical V1 backend never call a backend", async () => {
    expect((await proxyRequest(new Request("https://staging.example/api/health"), {}, neverFetch)).status).toBe(503);
    const pointed = await proxyRequest(new Request("https://staging.example/api/projects"), { APP_ENV: "staging", V2_API_ORIGIN: `https://${PRODUCTION_V2_HOST}` }, neverFetch);
    expect(pointed.status).toBe(503);
    expect(await pointed.json()).toEqual({ error: "staging_points_at_production" });
    const v1 = await proxyRequest(new Request("https://staging.example/api/session/start", { method: "POST" }), { APP_ENV: "staging", V2_API_ORIGIN: "http://127.0.0.1:9" }, neverFetch);
    expect(v1.status).toBe(410);
    expect(await v1.json()).toEqual({ error: "v1_disabled" });
    expect(resolveUpstream({ APP_ENV: "production", V2_API_ORIGIN: "https://mnotation-api-staging.xmeng19.workers.dev" }, "/api/health")).toEqual({ ok: false, status: 503, error: "production_origin_mismatch" });
    expect(resolveUpstream({ APP_ENV: "production", V2_API_ORIGIN: `https://${PRODUCTION_V2_HOST}` }, "/api/session/start")).toEqual({ ok: false, status: 410, error: "v1_unconfigured" });
    expect(resolveUpstream({ APP_ENV: "staging", V2_API_ORIGIN: "http://evil.example" }, "/api/health")).toEqual({ ok: false, status: 503, error: "api_unconfigured" });
  });

  it("production V2 and V1 go to their own pinned hosts, and only through the supplied fetch", async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const env = { APP_ENV: "production", V2_API_ORIGIN: `https://${PRODUCTION_V2_HOST}`, V1_API_ORIGIN: `https://${PRODUCTION_V1_HOST}` };
    expect((await proxyRequest(new Request("https://mnotation.pages.dev/api/health"), env, fetchImpl)).status).toBe(200);
    expect((await proxyRequest(new Request("https://mnotation.pages.dev/api/session/start", { method: "POST", body: "{}" }), env, fetchImpl)).status).toBe(200);
    expect(seen[0]).toBe(`https://${PRODUCTION_V2_HOST}/api/health`);
    expect(seen[1]).toBe(`https://${PRODUCTION_V1_HOST}/api/session/start`);
    expect(seen.some((u) => u.includes("127.0.0.1"))).toBe(false);
  });
});
