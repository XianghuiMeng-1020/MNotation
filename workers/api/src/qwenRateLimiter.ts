/**
 * Durable Object: global rate limiter for Qwen API calls.
 * - Honours QWEN_MAX_CONCURRENT (default 40 for 60-person live sessions).
 * - Returns 429 when the in-flight slots are exhausted so the caller can back off / queue.
 */
const DEFAULT_MAX = 40;
const ABSOLUTE_MAX = 80;

export class QwenRateLimiter {
  private inflight = 0;
  private readonly max: number;

  constructor(_state: DurableObjectState, env: { QWEN_MAX_CONCURRENT?: string }) {
    const parsed = parseInt(env?.QWEN_MAX_CONCURRENT ?? "", 10);
    this.max = Number.isFinite(parsed) && parsed >= 1 && parsed <= ABSOLUTE_MAX ? parsed : DEFAULT_MAX;
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/acquire")) {
      if (this.inflight >= this.max) {
        return new Response(JSON.stringify({ ok: false, inflight: this.inflight, max: this.max }), {
          status: 429,
          headers: { "Content-Type": "application/json" }
        });
      }
      this.inflight += 1;
      return new Response(JSON.stringify({ ok: true, inflight: this.inflight, max: this.max }), {
        headers: { "Content-Type": "application/json" }
      });
    }
    if (url.pathname.endsWith("/release")) {
      this.inflight = Math.max(0, this.inflight - 1);
      return new Response(JSON.stringify({ ok: true, inflight: this.inflight, max: this.max }), {
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ inflight: this.inflight, max: this.max }), {
      headers: { "Content-Type": "application/json" }
    });
  }
}
