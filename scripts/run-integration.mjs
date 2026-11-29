#!/usr/bin/env node
/**
 * Starts a throw-away local Worker (wrangler dev --local, fresh D1/R2/DO state in a temp dir),
 * applies all migrations, runs the integration tests against it, then shuts everything down.
 * Needs no Cloudflare account, no secrets, no network.
 *
 *   npm run test:integration            # all integration tests
 *   npm run test:integration -- -t "G01" # extra args are passed to vitest
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = process.env.IT_PORT ?? "8799";
const dir = mkdtempSync(join(tmpdir(), "mnotation-it-"));
const extra = process.argv.slice(2);
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: "inherit", ...opts });

console.log(`[it] state dir ${dir}`);
let r = sh("npx", ["wrangler", "d1", "migrations", "apply", "mnotation_db", "--local", "--persist-to", dir]);
if (r.status !== 0) process.exit(r.status ?? 1);

const dev = spawn("npx", [
  "wrangler", "dev", "--local", "--port", port, "--persist-to", dir,
  "--var", "AUTH_COOKIE_SECRET:integration-test-secret",
  "--var", `ALLOWED_ORIGINS:http://localhost:5173`,
  ...(process.env.IT_VARS ? process.env.IT_VARS.split(" ").flatMap((v) => ["--var", v]) : [])
], { stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = "";
dev.stdout.on("data", (d) => (log += d));
dev.stderr.on("data", (d) => (log += d));
const stop = () => { try { process.kill(-dev.pid, "SIGTERM"); } catch { /* already gone */ } rmSync(dir, { recursive: true, force: true }); };
process.on("SIGINT", () => { stop(); process.exit(130); });

let ready = false;
for (let i = 0; i < 120 && !ready; i++) {
  try { ready = (await fetch(`http://localhost:${port}/api/health`)).ok; } catch { /* not yet */ }
  if (!ready) await new Promise((res) => setTimeout(res, 500));
}
if (!ready) { console.error("[it] worker did not start:\n" + log.slice(-3000)); stop(); process.exit(1); }
console.log("[it] worker ready");

r = sh("npx", ["vitest", "run", "--config", "vitest.integration.config.mts", ...extra], { env: { ...process.env, API_BASE: `http://localhost:${port}` } });
if (process.env.IT_SHOW_LOG) console.log(log);
stop();
process.exit(r.status ?? 1);
