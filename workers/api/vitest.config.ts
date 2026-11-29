import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["workers/api/src/__tests__/**/*.test.ts"],
    // integration tests need a running local Worker: `npm run test:integration`
    exclude: ["workers/api/src/__tests__/integration/**", "**/node_modules/**"]
  }
});
