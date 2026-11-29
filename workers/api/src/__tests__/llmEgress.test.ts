import { afterEach, describe, expect, it, vi } from "vitest";
import { suggestCodebookFromSamples } from "../llm";

const env = (vars: Record<string, string>) => vars as any;

describe("codebook helper never sends corpus text without a configured provider", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("makes no request when no provider key is set", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await suggestCodebookFromSamples(env({}), ["private excerpt"])).toEqual({ raw: "", labels: [] });
    expect(f).not.toHaveBeenCalled();
  });

  it("makes no request in demonstration mode, even with keys set", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await suggestCodebookFromSamples(env({ LLM_FORCE_MOCK: "true", QWEN_API_KEY: "k", OPENAI_API_KEY: "k", CUSTOM_LLM_BASE_URL: "https://llm.example" }), ["private excerpt"]);
    expect(f).not.toHaveBeenCalled();
  });

  it("calls only the configured provider and parses a fenced JSON answer", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "```json\n{\"labels\":[{\"code\":\"praise\",\"description\":\"d\"}]}\n```" } }] })));
    vi.stubGlobal("fetch", f);
    const r = await suggestCodebookFromSamples(env({ OPENAI_API_KEY: "k" }), ["excerpt"]);
    expect(f).toHaveBeenCalledTimes(1);
    expect(String((f.mock.calls[0] as unknown[])[0])).toContain("api.openai.com");
    expect(r.labels.map((l) => l.code)).toEqual(["PRAISE"]);
  });
});
