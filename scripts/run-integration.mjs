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
import { startLlmStub } from "./llm-stub.mjs";

const port = process.env.IT_PORT ?? "8799";
const dir = mkdtempSync(join(tmpdir(), "mnotation-it-"));
const extra = process.argv.slice(2);
const run = (cmd, args, opts = {}) => new Promise((res) => spawn(cmd, args, { stdio: "inherit", ...opts }).on("exit", (status) => res({ status })));
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: "inherit", ...opts });

console.log(`[it] state dir ${dir}`);
let r = sh("npx", ["wrangler", "d1", "migrations", "apply", "mnotation_db", "--local", "--persist-to", dir]);
if (r.status !== 0) process.exit(r.status ?? 1);

const stubPort = Number(process.env.IT_STUB_PORT ?? 8798);
const stub = await startLlmStub(stubPort);

const dev = spawn("npx", [
  "wrangler", "dev", "--local", "--port", port, "--persist-to", dir,
  "--var", "AUTH_COOKIE_SECRET:integration-test-secret",
  "--var", `ALLOWED_ORIGINS:http://localhost:5173`,
  "--var", `CUSTOM_LLM_BASE_URL:http://localhost:${stubPort}/v1`,
  "--var", "CUSTOM_LLM_API_KEY:stub-key-not-secret",
  "--var", "GIT_SHA:integration-test-commit",
  // Present so the tests can show that survey import never falls back to a deployment-wide token.
  "--var", "QUALTRICS_API_TOKEN:deployment-token-must-not-be-used",
  "--var", "OPERATOR_TOKEN:integration-operator-token",
  "--var", "ALLOW_SHORT_ACTIVATION:true",
  ...(process.env.IT_VARS ? process.env.IT_VARS.split(" ").flatMap((v) => ["--var", v]) : [])
], { stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = "";
dev.stdout.on("data", (d) => (log += d));
dev.stderr.on("data", (d) => (log += d));
const stop = () => { stub.server.close(); try { process.kill(-dev.pid, "SIGTERM"); } catch { /* already gone */ } rmSync(dir, { recursive: true, force: true }); };
process.on("SIGINT", () => { stop(); process.exit(130); });

let ready = false;
for (let i = 0; i < 120 && !ready; i++) {
  try { ready = (await fetch(`http://localhost:${port}/api/health`)).ok; } catch { /* not yet */ }
  if (!ready) await new Promise((res) => setTimeout(res, 500));
}
if (!ready) { console.error("[it] worker did not start:\n" + log.slice(-3000)); stop(); process.exit(1); }
console.log("[it] worker ready");

// async spawn: the in-process LLM stub must keep serving while vitest runs
r = await run("npx", ["vitest", "run", "--config", "vitest.integration.config.mts", ...extra], { env: { ...process.env, API_BASE: `http://localhost:${port}`, IT_STATE_DIR: dir, STUB_BASE: `http://localhost:${stubPort}` } });
if (process.env.IT_SHOW_LOG || r.status !== 0) console.log(log.slice(-6000));
// Post-run database checks (trigger protection, orphan rows) need exclusive access to the SQLite files,
// so they run after the Worker is stopped, against the state the integration run left behind.
let post = { status: 0 };
if (r.status === 0 && extra.length === 0) {
  try { process.kill(-dev.pid, "SIGTERM"); } catch { /* gone */ }
  await new Promise((res) => setTimeout(res, 1500));
  post = sh("npx", ["vitest", "run", "--config", "vitest.postrun.config.mts"], { env: { ...process.env, IT_STATE_DIR: dir } });
}
stop();
process.exit(r.status || post.status || 0);
