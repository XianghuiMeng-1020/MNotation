import type { Env } from "./types";

export type RunInput = {
  text: string;
  labels: string[];
  prompt: string;
  mode: "prompt1" | "prompt2" | "custom";
  /** Optional few-shot examples block appended to the system prompt */
  fewShotBlock?: string;
  /** Use the deterministic demonstration provider (no network, no credentials) */
  mock?: boolean;
  /** Sampling temperature for live providers (default 0). */
  temperature?: number;
  /** Distinguishes repeated samples of the same unit for the deterministic mock (ED-AL sampling). */
  sampleKey?: string;
  /** Document context scope only: the parent document with the unit marked (see documentContext.llmDocumentText). */
  documentContext?: string;
};

export type LlmRunResult = {
  /** null when the model answered but the answer is not a valid codebook label */
  label: string | null;
  raw: string;
  model: string;
  provider: string;
  /** Model SELF-REPORTED confidence if it supplied one. Not calibrated; never fabricated. */
  confidence: number | null;
  reasoning: string | null;
  valid: boolean;
};

export class LlmError extends Error {
  constructor(public code: "no_llm_provider" | "llm_timeout" | "llm_rate_limited" | "llm_upstream_error" | "llm_auth_error", message: string, public httpStatus = 502) {
    super(message);
  }
}

export const LLM_TIMEOUT_MS = 25_000;

/** FNV-1a 32-bit; stable across runtimes. */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Strictly parse a model answer. Returns valid=false (never a guessed label) when the answer is not
 * exactly one of the codebook labels.
 */
export function parseModelAnswer(text: string, labels: string[]): { label: string | null; confidence: number | null; reasoning: string | null; valid: boolean } {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  try {
    const obj = JSON.parse(trimmed);
    if (typeof obj?.label === "string" && labels.includes(obj.label)) {
      const c = typeof obj.confidence === "number" && Number.isFinite(obj.confidence) ? Math.min(1, Math.max(0, obj.confidence)) : null;
      const r = typeof obj.reasoning === "string" ? obj.reasoning : typeof obj.explanation === "string" ? obj.explanation : null;
      return { label: obj.label, confidence: c, reasoning: r, valid: true };
    }
  } catch {
    /* not JSON: accept only an exact bare label */
  }
  if (labels.includes(trimmed)) return { label: trimmed, confidence: null, reasoning: null, valid: true };
  return { label: null, confidence: null, reasoning: null, valid: false };
}

export function buildSystemPrompt(input: RunInput) {
  const base = `${input.prompt}\nAllowed labels: ${input.labels.join(", ")}\nOutput JSON only: {"label":"ONE_ALLOWED_LABEL","confidence":0.0-1.0 (optional self-estimate),"reasoning":"short explanation"}`;
  const withContext = input.documentContext
    ? `${base}\nThe user message contains the whole document for context; code ONLY the unit marked [[TARGET]] … [[/TARGET]] (repeated after "Unit to code").`
    : base;
  if (input.fewShotBlock) return `${withContext}\n\nExamples:\n${input.fewShotBlock}`;
  return withContext;
}

export function buildUserMessage(input: Pick<RunInput, "text" | "documentContext">) {
  return input.documentContext ? `Document:\n${input.documentContext}\n\nUnit to code:\n${input.text}` : input.text;
}

/** Deterministic demonstration provider. NOT a language model; results carry no evidence of model quality. */
export function runMock(input: RunInput): LlmRunResult {
  const idx = fnv1a(`${input.mode}\u0000${input.mode === "custom" ? input.prompt : ""}\u0000${input.text}${input.sampleKey ? `\u0000${input.sampleKey}` : ""}`) % Math.max(1, input.labels.length);
  const label = input.labels[idx] ?? null;
  return {
    label,
    raw: JSON.stringify({ label, note: "deterministic mock" }),
    model: "mock-v1",
    provider: "mock-deterministic",
    confidence: null,
    reasoning: "Demonstration mode: this label was chosen by a deterministic hash of the text, not by a language model.",
    valid: label !== null
  };
}

async function chat(base: string, apiKey: string | undefined, model: string, input: RunInput, provider: string): Promise<LlmRunResult> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${base.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        temperature: input.temperature ?? 0,
        messages: [
          { role: "system", content: buildSystemPrompt(input) },
          { role: "user", content: buildUserMessage(input) }
        ]
      })
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw new LlmError("llm_timeout", `The AI provider did not respond within ${LLM_TIMEOUT_MS / 1000}s.`, 504);
    throw new LlmError("llm_upstream_error", "The AI provider could not be reached.", 502);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 429) throw new LlmError("llm_rate_limited", "The AI provider is rate-limiting requests. Please wait a moment and retry.", 429);
  if (res.status === 401 || res.status === 403) throw new LlmError("llm_auth_error", "The AI provider rejected the configured credentials. Ask the project owner to check the API key.", 502);
  if (!res.ok) throw new LlmError("llm_upstream_error", `The AI provider returned an error (HTTP ${res.status}).`, 502);
  let json: any;
  try { json = await res.json(); } catch { throw new LlmError("llm_upstream_error", "The AI provider returned an unreadable response.", 502); }
  const raw = String(json?.choices?.[0]?.message?.content ?? "");
  const parsed = parseModelAnswer(raw, input.labels);
  return { ...parsed, raw, model, provider };
}

/**
 * Run exactly ONE provider (mock if requested, else the first configured: custom OpenAI-compatible,
 * Qwen, OpenAI). There is no silent fallback to a fabricated label: unconfigured or failing providers
 * raise LlmError so callers can report it.
 */
/**
 * A reviewer-demonstration account, a project in demonstration mode, or a deployment that forces the mock
 * never calls a paid provider. The rule lives in one place so the three call sites cannot drift apart.
 */
export function callerMustUseMock(env: Pick<Env, "LLM_FORCE_MOCK">, opts: { projectProvider: "mock" | "live"; demo: boolean }): boolean {
  return opts.projectProvider === "mock" || env.LLM_FORCE_MOCK === "true" || opts.demo;
}

/** Reviewer-demonstration accounts must not be able to spend a deployment-wide provider key, whatever the project setting says. */
export async function userIsDemo(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT demo FROM users WHERE user_id=?").bind(userId).first<{ demo: number }>();
  return row?.demo === 1;
}

export async function runProposal(env: Env, input: RunInput): Promise<LlmRunResult> {
  if (input.mock || env.LLM_FORCE_MOCK === "true") return runMock(input);
  if (env.CUSTOM_LLM_BASE_URL) return chat(env.CUSTOM_LLM_BASE_URL, env.CUSTOM_LLM_API_KEY, env.CUSTOM_LLM_MODEL ?? "llama3", input, "custom");
  if (env.QWEN_API_KEY) return chat(env.QWEN_BASE_URL ?? "https://dashscope.aliyuncs.com/compatible-mode/v1", env.QWEN_API_KEY, "qwen-plus", input, "qwen");
  if (env.OPENAI_API_KEY) return chat(env.OPENAI_BASE_URL ?? "https://api.openai.com/v1", env.OPENAI_API_KEY, env.OPENAI_MODEL ?? "gpt-4o-mini", input, "openai");
  throw new LlmError("no_llm_provider", "No AI provider is configured for this deployment. Switch the project to Demonstration mode, or ask the administrator to configure a provider (see DEPLOYMENT.md).", 503);
}

/** Suggest a codebook from sample texts (JSON array of {code, description}) */
export async function suggestCodebookFromSamples(env: Env, samples: string[], opts?: { forceMock?: boolean }): Promise<{ raw: string; labels: Array<{ code: string; description: string }> }> {
  const system =
    "You are a qualitative research assistant. Given short text excerpts from the same corpus, propose a concise coding scheme with 5-12 codes. Output JSON only: {\"labels\":[{\"code\":\"SNAKE_CASE\",\"description\":\"...\"},...]}";
  const user = `Excerpts (numbered):\n${samples.map((s, i) => `${i + 1}. ${s.slice(0, 800)}`).join("\n\n")}`;
  const tryProviders: Array<() => Promise<Response>> = [
    async () => {
      const base = env.CUSTOM_LLM_BASE_URL?.replace(/\/$/, "");
      if (!base) throw new Error("skip");
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (env.CUSTOM_LLM_API_KEY) headers.Authorization = `Bearer ${env.CUSTOM_LLM_API_KEY}`;
      return fetch(`${base}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: env.CUSTOM_LLM_MODEL ?? "llama3",
          temperature: 0.2,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user }
          ]
        })
      });
    },
    async () => {
      if (!env.QWEN_API_KEY) throw new Error("skip");
      return fetch(`${env.QWEN_BASE_URL ?? "https://dashscope.aliyuncs.com/compatible-mode/v1"}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.QWEN_API_KEY}` },
        body: JSON.stringify({
          model: "qwen-plus",
          temperature: 0.2,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user }
          ]
        })
      });
    },
    async () => {
      if (!env.OPENAI_API_KEY) throw new Error("skip");
      return fetch(`${env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        body: JSON.stringify({
          model: env.OPENAI_MODEL ?? "gpt-4o-mini",
          temperature: 0.2,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user }
          ]
        })
      });
    }
  ];
  let raw = "";
  // Demonstration deployments must not send corpus text to any provider.
  if (env.LLM_FORCE_MOCK === "true" || opts?.forceMock) return { raw, labels: [] };
  for (const fn of tryProviders) {
    try {
      const res = await fn();
      if (!res.ok) continue;
      const json = await res.json<any>();
      raw = json?.choices?.[0]?.message?.content ?? "";
      if (raw) break;
    } catch {
      /* next */
    }
  }
  let labels: Array<{ code: string; description: string }> = [];
  try {
    const obj = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    if (Array.isArray(obj?.labels)) {
      labels = obj.labels
        .filter((x: any) => x && typeof x.code === "string")
        .map((x: any) => ({
          code: String(x.code).toUpperCase().replace(/\s+/g, "_"),
          description: String(x.description ?? "")
        }));
    }
  } catch {
    /* empty */
  }
  return { raw, labels };
}

export async function pingLlm(env: Env) {
  const status = {
    qwen: Boolean(env.QWEN_API_KEY),
    openai: Boolean(env.OPENAI_API_KEY),
    custom: Boolean(env.CUSTOM_LLM_BASE_URL),
    mock: true,
    force_mock: env.LLM_FORCE_MOCK === "true"
  };
  return status;
}
