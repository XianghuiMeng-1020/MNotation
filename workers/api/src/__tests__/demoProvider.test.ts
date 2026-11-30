import { describe, expect, it } from "vitest";
import { callerMustUseMock } from "../llm";

describe("reviewer demonstration accounts cannot spend a deployment provider key", () => {
  const live = { LLM_FORCE_MOCK: undefined } as { LLM_FORCE_MOCK?: string };
  it("a demo caller is forced to the mock provider even when the project is set to live and a key is configured", () => {
    expect(callerMustUseMock(live, { projectProvider: "live", demo: true })).toBe(true);
  });
  it("a non-demo caller on a live project is not forced to the mock provider", () => {
    expect(callerMustUseMock(live, { projectProvider: "live", demo: false })).toBe(false);
  });
  it("demonstration mode and the deployment-wide mock switch still force the mock provider", () => {
    expect(callerMustUseMock(live, { projectProvider: "mock", demo: false })).toBe(true);
    expect(callerMustUseMock({ LLM_FORCE_MOCK: "true" }, { projectProvider: "live", demo: false })).toBe(true);
  });
});
