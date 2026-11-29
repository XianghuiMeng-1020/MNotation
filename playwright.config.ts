import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests. Default: start a throw-away local API (scripts/e2e-api.mjs, no secrets) and the built web app
 * (vite preview with the /api proxy). Set PLAYWRIGHT_BASE_URL to run against an already-running deployment instead.
 *
 *   npm run test:e2e                       # chromium desktop (fast, default)
 *   E2E_ALL=1 npm run test:e2e             # chromium + firefox + webkit, desktop and mobile viewports
 */
const external = !!process.env.PLAYWRIGHT_BASE_URL;
const all = !!process.env.E2E_ALL;
const projects = [
  { name: "chromium", use: { ...devices["Desktop Chrome"] } },
  ...(all
    ? [
        { name: "firefox", use: { ...devices["Desktop Firefox"] } },
        { name: "webkit", use: { ...devices["Desktop Safari"] } },
        { name: "mobile-chrome", use: { ...devices["Pixel 7"] } },
        { name: "mobile-safari", use: { ...devices["iPhone 14"] } }
      ]
    : [])
];
export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 120_000,
  globalTimeout: process.env.CI ? 30 * 60_000 : undefined,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["json", { outputFile: "test-results/e2e-report.json" }]],
  webServer: external
    ? undefined
    : [
        { command: "node scripts/e2e-api.mjs", url: "http://127.0.0.1:8787/api/health", reuseExistingServer: false, timeout: 180_000, stdout: "ignore" as const, stderr: "ignore" as const, gracefulShutdown: { signal: "SIGTERM" as const, timeout: 10_000 } },
        { command: "npm run build --prefix apps/web && cd apps/web && npx vite preview --host 127.0.0.1 --port 4173 --strictPort", url: "http://127.0.0.1:4173", reuseExistingServer: false, timeout: 180_000, stdout: "ignore" as const, stderr: "ignore" as const, gracefulShutdown: { signal: "SIGTERM" as const, timeout: 10_000 } }
      ],
  use: { baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:4173", actionTimeout: 20_000, navigationTimeout: 30_000, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects
});
