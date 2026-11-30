import { defineConfig } from "vitest/config";
export default defineConfig({ test: { environment: "node", include: ["workers/api/src/__tests__/postrun/**/*.test.ts"], testTimeout: 60_000 } });
