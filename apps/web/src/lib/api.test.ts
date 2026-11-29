import { afterEach, describe, expect, it, vi } from "vitest";
import { api, describeApiError } from "./api";

function captureFetch() {
  const calls: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    calls.push(init);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

describe("request timeout", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a GET carries an abort signal, so a stalled connection cannot leave a page loading forever", async () => {
    const calls = captureFetch();
    await api.getCodingScheme("prj_x");
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("a write is never timed out", async () => {
    const calls = captureFetch();
    await api.submitLabel("prj_x", { item_id: "i", label: "A", phase: "normal" } as any);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].signal).toBeUndefined();
  });

  it("a timed-out request is reported as such, not as a generic error", () => {
    expect(describeApiError(new DOMException("signal timed out", "TimeoutError"))).toMatch(/did not answer in time/);
  });
});
