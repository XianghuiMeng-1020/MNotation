#!/usr/bin/env node
/**
 * Wrangler 4.80 compiles Pages Functions from ./functions in the process working directory.
 * `wrangler pages deploy apps/web/dist` run from the repository root uploads the static site and
 * leaves /api as the SPA HTML. The verified command runs from apps/web and deploys ./dist.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const fail = (message) => {
  console.error(`FAIL  ${message}`);
  process.exitCode = 1;
};
const ok = (message) => console.log(`PASS  ${message}`);

const proxy = join(root, "apps/web/functions/api/[[path]].ts");
const routing = join(root, "apps/web/functions/api/routing.ts");
if (!existsSync(proxy) || !readFileSync(proxy, "utf8").includes("proxyRequest")) fail("apps/web/functions/api/[[path]].ts is missing the proxy");
else ok("Pages Function source is apps/web/functions and calls proxyRequest");
if (!existsSync(routing) || !readFileSync(routing, "utf8").includes("APP_ENV")) fail("apps/web/functions/api/routing.ts is missing the fail-closed router");
else ok("routing.ts fails closed without APP_ENV");

const workflow = readFileSync(join(root, ".github/workflows/deploy.yml"), "utf8");
const step = workflow.split("- name: Deploy Pages")[1] ?? "";
const command = (step.match(/run:.*pages deploy[^\n]*/)?.[0] ?? "").trim();
if (!/working-directory:\s*apps\/web/.test(step.slice(0, 500))) fail("Deploy Pages working-directory is not apps/web");
else ok("Deploy Pages runs in apps/web");
if (!/pages deploy dist( |$)/.test(command) || command.includes("apps/web/dist")) fail(`Pages deploy command is not 'pages deploy dist' from apps/web: ${command || "(missing)"}`);
else ok("Pages deploy uploads ./dist from apps/web");

const docs = readFileSync(join(root, "DEPLOYMENT.md"), "utf8");
if (docs.includes("pages deploy apps/web/dist")) fail("DEPLOYMENT.md still tells operators to deploy apps/web/dist from the repository root");
else ok("DEPLOYMENT.md does not use the root dist path");

if (process.exitCode) process.exit(process.exitCode);
console.log("Pages deploy layout ok");
