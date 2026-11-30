#!/usr/bin/env node
// Static contract check: every /api path the frontend calls must be served by the worker in this repo.
// Output: a list of frontend calls with no matching worker route. Exit 1 if any exist outside the declared V1-workshop allowlist.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(import.meta.url), "..", "..");
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? (f === "node_modules" || f === "__tests__" ? [] : walk(p)) : [p]; });
const norm = (p) => p.replace(/\$\{[^}]*\}/g, ":p").replace(/\$\{.*$/, "").replace(/:[A-Za-z_]+/g, ":p").replace(/\?.*$/, "").replace(/\/+$/, "");

// worker routes: app.METHOD("/api/..."), including routes registered through helper modules
const routes = new Set();
for (const f of walk(join(root, "workers/api/src")).filter((f) => f.endsWith(".ts"))) {
  let src = readFileSync(f, "utf8");
  const bm = src.match(/const base\s*=\s*["'`]([^"'`]+)["'`]/);
  if (bm) src = src.replace(/\$\{base\}/g, bm[1]);
  for (const m of src.matchAll(/\b(?:app|api|r)\.(get|post|put|patch|delete|all)\(\s*["'`]([^"'`]+)["'`]/g)) routes.add(`${m[1].toUpperCase()} ${norm(m[2])}`);
  for (const m of src.matchAll(/\b(?:app|api|r)\.(get|post|put|patch|delete|all)\(\s*`([^`]+)`/g)) routes.add(`${m[1].toUpperCase()} ${norm(m[2])}`);
}
const routeList = [...routes];
const matches = (method, path) => routeList.some((r) => { const [m, p] = r.split(" "); return (m === method || m === "ALL") && (p === path || new RegExp("^" + p.replace(/:p/g, "[^/]+") + "$").test(path)); });

// frontend calls
const calls = [];
for (const f of walk(join(root, "apps/web/src")).filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith(".test.ts"))) {
  const src = readFileSync(f, "utf8");
  const lines = src.split("\n");
  lines.forEach((line, i) => {
    for (const m of line.matchAll(/[`"'](\/api\/[^`"']*)[`"']/g)) {
      let ctx = line.slice(m.index + m[0].length) + " " + lines.slice(i + 1, i + 3).join(" ");
      const nxt = ctx.search(/\/api\//); if (nxt >= 0) ctx = ctx.slice(0, nxt);
      const mm = ctx.match(/method:\s*["'](GET|POST|PUT|PATCH|DELETE)["']/);
      calls.push({ file: relative(root, f), line: i + 1, method: mm ? mm[1] : "GET", path: norm(m[1]) });
    }
  });
}
const missing = calls.filter((c) => !matches(c.method, c.path));
// Prefixes served by the V2 worker (also what functions/api/[[path]].ts proxies to it). Everything else is the hosted V1 workshop backend.
const V2_PREFIX = /^\/api\/(projects|auth|health|llm\/ping|operator)(\/|$)/;
const v1Only = missing.filter((c) => !V2_PREFIX.test(c.path));
const broken = missing.filter((c) => V2_PREFIX.test(c.path));
const fmt = (c) => `${c.method} ${c.path}  (${c.file}:${c.line})`;
console.log(JSON.stringify({ worker_routes: routeList.length, frontend_calls: calls.length, v2_unserved: broken.map(fmt), v1_hosted_only: v1Only.map(fmt) }, null, 2));
if (broken.length) { console.error(`\nFAIL: ${broken.length} frontend call(s) to V2-served prefixes have no worker route`); process.exit(1); }
console.error(`\nOK: every /api/projects|auth|health call matches a worker route. ${v1Only.length} calls target the hosted V1 workshop backend only (gated by VITE_ENABLE_V1_WORKSHOP).`);
