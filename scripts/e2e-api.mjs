#!/usr/bin/env node
/**
 * Throw-away local API for browser tests: fresh D1/R2/DO state in a temp dir, all migrations applied,
 * `wrangler dev --local` on E2E_API_PORT (default 8787, the port the Vite proxy expects).
 * No Cloudflare account, no secrets, no real LLM (the browser tests use the deterministic mock provider).
 * Runs until killed; cleans its state dir on exit.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = process.env.E2E_API_PORT ?? "8787";
const dir = mkdtempSync(join(tmpdir(), "mnotation-e2e-"));
const m = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "mnotation_db", "--local", "--persist-to", dir], { stdio: "inherit", env: { ...process.env, CI: "1" } });
if (m.status !== 0) process.exit(m.status ?? 1);
const dev = spawn("npx", [
  "wrangler", "dev", "--local", "--port", port, "--persist-to", dir,
  "--var", "AUTH_COOKIE_SECRET:e2e-test-secret",
  "--var", "ALLOWED_ORIGINS:http://127.0.0.1:4173,http://localhost:4173,http://localhost:5173",
  // Fresh e-mails can set a password here. This is the isolated reviewer-demonstration pathway: the accounts it
  // creates are marked demo and cannot call a paid model. An e-mail that already has an account still needs an activation code.
  "--var", "REVIEWER_DEMO:true"
], { stdio: "inherit", detached: true });
// wrangler runs in its own process group; it must be stopped explicitly or it keeps the port (and the test runner) alive.
const stop = () => {
  try { process.kill(-dev.pid, "SIGTERM"); } catch { /* gone */ }
  try { spawnSync("sleep", ["1"]); process.kill(-dev.pid, "SIGKILL"); } catch { /* gone */ }
  rmSync(dir, { recursive: true, force: true });
};
process.on("SIGINT", () => { stop(); process.exit(0); });
process.on("SIGTERM", () => { stop(); process.exit(0); });
dev.on("exit", () => { rmSync(dir, { recursive: true, force: true }); process.exit(0); });
