import { describe, expect, it, afterAll } from "vitest";
import { devRuntime, Client, newProject, importFile, uniq } from "./client";

/**
 * Workload: ~100 simultaneous sessions with the deterministic mock provider (no real model is called).
 * Pass criteria are correctness invariants, not speed: every session finishes, every unit has exactly one H2,
 * Accept All is exactly-once under concurrent duplicate submission, and no 5xx occurs.
 */
const SESSIONS = Number(process.env.CONCURRENCY_SESSIONS ?? 100);
const UNITS = 6;
const csv = "id,text\n" + Array.from({ length: UNITS }, (_, i) => `u${i + 1},"Concurrent session sentence number ${i + 1}."`).join("\n");

async function session(n: number) {
  const errors: string[] = [];
  const note = (where: string, r: { status: number; text: string; json?: any }) => { if (r.status >= 500) errors.push(`${where}: ${r.status} ${r.text.slice(0, 120)}`); return r; };
  const c = await new Client(`load-${n}-${uniq()}@example.org`).login();
  const pid = await newProject(c, `load ${n}`);
  const imp = await importFile(c, pid, new TextEncoder().encode(csv), "csv");
  note("process", imp.proc!);
  note("assign", await c.post(`/api/projects/${pid}/assignments/generate`));
  const items = ((await c.get(`/api/projects/${pid}/data-items?limit=100`)).json.items as any[]).map((i) => i.item_id as string);
  const labels = ["POSITIVE", "NEGATIVE", "NEUTRAL"];
  await Promise.all(items.map((id, i) => c.post(`/api/projects/${pid}/labeling/submit`, { item_id: id, label: labels[(i + n) % 3], phase: "normal" }).then((r) => note("h1", r))));
  note("settings", await c.post(`/api/projects/${pid}/phase2/settings`, { llm_provider: "mock" }));
  note("open", await c.post(`/api/projects/${pid}/phase2/open`, { open: true }));
  const props = await Promise.all(items.map((id) => c.post(`/api/projects/${pid}/phase2/proposal`, { item_id: id, prompt_condition: "prompt1" }).then((r) => note("proposal", r))));
  const list = props.map((r, i) => ({ item_id: items[i], proposal_id: r.json?.proposal?.proposal_id as string }));
  // two simultaneous, identical Accept All requests with the same request id: exactly one batch must result
  const body = { prompt_condition: "prompt1", items: list, expected_count: list.length, client_request_id: `req-${n}` };
  const [r1, r2] = await Promise.all([c.post(`/api/projects/${pid}/phase2/accept-all`, body), c.post(`/api/projects/${pid}/phase2/accept-all`, body)]);
  note("accept-all-1", r1); note("accept-all-2", r2);
  // allowed outcomes of two simultaneous identical requests: one wins; the other is an idempotent replay (200) or a retryable conflict (409), never a second batch
  const okOnes = [r1, r2].filter((r) => r.status === 200);
  const conflicts = [r1, r2].filter((r) => r.status === 409 && r.json?.error === "conflict_retry");
  if (okOnes.length + conflicts.length !== 2 || okOnes.length < 1) errors.push(`accept-all statuses ${r1.status}/${r2.status}: ${r1.text.slice(0, 160)} | ${r2.text.slice(0, 160)}`);
  const winner = okOnes.find((r) => r.json?.idempotent === false) ?? okOnes[0];
  const replay = await c.post(`/api/projects/${pid}/phase2/accept-all`, body); // sequential retry after the dust settles: idempotent, same batch
  if (replay.status !== 200 || replay.json?.idempotent !== true || replay.json?.batch_id !== winner.json?.batch_id) errors.push(`replay not idempotent: ${replay.status} ${replay.text.slice(0, 160)}`);
  const dash = (await c.get(`/api/projects/${pid}/phase2/dashboard`)).json;
  return { errors, statuses: [r1.status, r2.status], h2: dash?.h2_total, bulk: dash?.interaction_counts?.bulk_accept, items: items.length, missing: dash?.h2_missing };
}

describe("concurrent workload", () => {
  it(`${SESSIONS} simultaneous sessions complete with exactly one H2 per unit and no server errors`, async () => {
    const t0 = Date.now();
    const out = await Promise.all(Array.from({ length: SESSIONS }, (_, n) => session(n)));
    const ms = Date.now() - t0;
    const errors = out.flatMap((o) => o.errors);
    console.log(`[load] ${SESSIONS} sessions, ${ms} ms, server errors: ${errors.length}`);
    expect(errors).toEqual([]);
    for (const o of out) {
      expect(o.items).toBe(UNITS);
      expect(o.h2, JSON.stringify(o)).toBe(UNITS);
      expect(o.bulk).toBe(UNITS);
      expect(o.missing).toBe(0);
    }
  }, 600_000);
});

afterAll(() => { console.log(`[dev-runtime] worker-restart retries in concurrency: ${devRuntime.restartRetries}`); });
