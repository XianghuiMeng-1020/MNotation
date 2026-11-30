export type Phase = "normal" | "active" | "conflict_resolution";
export type Task = "manual" | "llm";
export type LlmMode = "prompt1" | "prompt2" | "custom";

export interface Env {
  DB: D1Database;
  UPLOADS: R2Bucket;
  STATS_HUB: DurableObjectNamespace;
  QWEN_LIMITER: DurableObjectNamespace;
  AL_RUNNER: DurableObjectNamespace;
  CHAT_HUB: DurableObjectNamespace;
  QWEN_BASE_URL?: string;
  QWEN_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  LLM_OPENAI_RATIO?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  AUTH_COOKIE_SECRET?: string;
  /** Shared secret for POST /api/operator/activations. When unset the route answers 404. */
  OPERATOR_TOKEN?: string;
  /** "true" allows a brand-new e-mail (no account row at all) to set a password at first sign-in. Such accounts are marked demo and cannot call a paid model. Existing and invited accounts still need an activation code. */
  REVIEWER_DEMO?: string;
  /** "true" lets an operator request an activation code that expires in 1–30 seconds. Tests only; never set in production. */
  ALLOW_SHORT_ACTIVATION?: string;
  /** PBKDF2 iterations for new account passwords (10 000–100 000, default 100 000); lower only if the plan's CPU limit requires it. */
  PASSWORD_HASH_ITERATIONS?: string;
  /** commit the deployed Worker was built from (set by the deploy workflow) */
  GIT_SHA?: string;
  ALLOW_HEADER_AUTH?: string;
  ALLOWED_ORIGINS?: string;
  IRR_AUTO_CHECK_INTERVAL?: string;
  IRR_LOW_THRESHOLD?: string;
  /** Optional OpenAI-compatible endpoint (Ollama/vLLM) */
  CUSTOM_LLM_BASE_URL?: string;
  CUSTOM_LLM_API_KEY?: string;
  CUSTOM_LLM_MODEL?: string;
  /** Frontend Sentry DSN (optional, for server-side proxy if needed) */
  SENTRY_DSN?: string;
  /** Global fallback Qualtrics token (prefer not to use; pass per-request api_token when possible). */
  /** "true" forces the deterministic demonstration provider for every project (useful for reviewers/CI). */
  LLM_FORCE_MOCK?: string;
}

export type UserIdentity = {
  userId: string;
  email: string;
  displayName: string;
};
