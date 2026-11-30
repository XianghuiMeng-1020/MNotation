import type { Env } from "./types";
import { nowIso } from "./utils";

const ACTIVATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

export type ActivationPurpose = "activate" | "reset";

/** SHA-256 hex. Tokens are stored only as this hash. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Equal length after hashing, so the comparison does not leak the secret's length or contents. */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < da.length; i++) diff |= da.charCodeAt(i) ^ db.charCodeAt(i);
  return diff === 0;
}

export function newActivationToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function ttlMs(env: Env, purpose: ActivationPurpose, requestedSeconds?: number): number {
  if (purpose === "reset") return RESET_TTL_MS;
  if (env.ALLOW_SHORT_ACTIVATION === "true" && requestedSeconds && requestedSeconds >= 1 && requestedSeconds <= 30) return requestedSeconds * 1000;
  return ACTIVATE_TTL_MS;
}

export async function issueActivation(env: Env, userId: string, email: string, purpose: ActivationPurpose, requestedSeconds?: number): Promise<{ token: string; expires_at: string }> {
  const token = newActivationToken();
  const expires_at = new Date(Date.now() + ttlMs(env, purpose, requestedSeconds)).toISOString();
  await env.DB.prepare("INSERT INTO account_activations(token_hash,user_id,email,purpose,expires_at,created_at) VALUES(?,?,?,?,?,?)")
    .bind(await sha256Hex(token), userId, email, purpose, expires_at, nowIso()).run();
  return { token, expires_at };
}

/**
 * Single-use, and only for the e-mail and purpose the token was issued for.
 * A mismatch, an expired token or a replay matches zero rows and is not consumed when it does not match,
 * except a replay: the row is already used, so the update matches nothing.
 */
export async function consumeActivation(env: Env, email: string, token: string, purpose: ActivationPurpose): Promise<{ ok: true; user_id: string } | { ok: false }> {
  if (!token || token.length < 20 || token.length > 200) return { ok: false };
  const hash = await sha256Hex(token);
  const now = nowIso();
  const claimed = await env.DB.prepare(
    "UPDATE account_activations SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>? AND email=? AND purpose=?"
  ).bind(now, hash, now, email, purpose).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return { ok: false };
  const row = await env.DB.prepare("SELECT user_id FROM account_activations WHERE token_hash=?").bind(hash).first<{ user_id: string }>();
  if (!row?.user_id) return { ok: false };
  return { ok: true, user_id: row.user_id };
}

/** Whether a token would be accepted, without consuming it (so a too-short password does not burn a valid code). */
export async function activationWouldMatch(env: Env, email: string, token: string, purpose: ActivationPurpose): Promise<boolean> {
  if (!token || token.length < 20 || token.length > 200) return false;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    "SELECT token_hash FROM account_activations WHERE token_hash=? AND used_at IS NULL AND expires_at>? AND email=? AND purpose=?"
  ).bind(hash, nowIso(), email, purpose).first();
  return !!row;
}
