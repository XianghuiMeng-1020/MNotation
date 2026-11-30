import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["workers/api/src/__tests__/integration/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000
  }
});
