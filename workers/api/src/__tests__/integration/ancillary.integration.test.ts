import { beforeAll, describe, expect, it } from "vitest";
import { API, Client, CODES, importFile, newProject, uniq } from "./client";

// Collaboration, agreement and analytics routes outside the H1/A/H2 core.
// Agreement values are checked against statsmodels / scikit-learn / `krippendorff` results for the same table (see irr.test.ts).

const X = "POSITIVE", Y = "NEGATIVE", Z = "MIXED";

let owner: Client, a: Client, b: Client, c: Client, outsider: Client;
let pid: string, items: string[], ids: Record<string, string>;
const P = (p: string) => `/api/projects/${pid}${p}`;

const raw = (cl: Client, method: string, path: string, body: string) =>
  fetch(`${API}${path}`, { method, headers: { "content-type": "application/json", cookie: cl.cookie }, body });

async function project(texts: string[], members: Client[] = []) {
  const id = await newProject(owner, "ancillary " + uniq());
  const csv = "id,text\n" + texts.map((t, i) => `u${i + 1},"${t}"`).join("\n");
  expect((await importFile(owner, id, new TextEncoder().encode(csv), "csv")).proc!.status).toBe(200);
  for (const m of members) expect((await owner.post(`/api/projects/${id}/members`, { email: m.email, role: "coder" })).status).toBe(200);
  await owner.post(`/api/projects/${id}/assignments/generate`);
  const its = ((await owner.get(`/api/projects/${id}/data-items?limit=100`)).json.items as any[]).map((i) => i.item_id as string);
  return { id, items: its };
}

beforeAll(async () => {
  owner = await new Client(`anc-owner-${uniq()}@example.org`).login();
  a = await new Client(`anc-a-${uniq()}@example.org`).login();
  b = await new Client(`anc-b-${uniq()}@example.org`).login();
  c = await new Client(`anc-c-${uniq()}@example.org`).login();
  outsider = await new Client(`anc-out-${uniq()}@example.org`).login();
  const p = await project(["one", "two", "three", "four", "five"], [a, b, c]);
  pid = p.id;
  items = p.items;
  const table: Array<[Client, number, string]> = [
    [a, 0, X], [b, 0, X], [c, 0, X],
    [a, 1, X], [b, 1, Y], [c, 1, X],
    [a, 2, Y], [b, 2, Y], [c, 2, Y],
    [a, 3, Y], [b, 3, Y], [c, 3, X],
    [a, 4, Z], [b, 4, X]
  ];
  for (const [cl, i, label] of table) expect((await cl.post(P("/labeling/submit"), { item_id: items[i], label, phase: "normal" })).status).toBe(200);
  const members = (await owner.get(P("/members"))).json.members as any[];
  ids = Object.fromEntries(members.map((m) => [m.email, m.user_id]));
});

describe("inter-rater reliability between coders (H1)", () => {
  it("is empty before any calculation and refuses non-members", async () => {
    expect((await owner.post(P("/irr/ai-suggest"))).json).toMatchObject({ source: "rule_based", snapshot_id: null });
    expect((await owner.get(P("/irr/per-category"))).json.per_category).toEqual({});
    for (const path of ["/irr/latest", "/irr/history", "/irr/per-category", "/irr/pairwise", "/irr/confusion-matrix", "/irr/drill"]) {
      expect((await outsider.get(P(path))).status).toBe(403);
    }
    expect((await outsider.post(P("/irr/calculate"))).status).toBe(403);
  });

  it("labels outside Phase 1 cannot be added through labeling/submit", async () => {
    expect((await a.post(P("/labeling/submit"), { item_id: items[4], label: Y, phase: "llm" })).status).toBeGreaterThanOrEqual(400);
  });

  it("calculates the coefficients, category agreement and confusion table from the H1 labels", async () => {
    const r = await owner.post(P("/irr/calculate"));
    expect(r.status).toBe(200);
    const s = r.json;
    expect(s.total_items).toBe(5);
    expect(s.fleiss_kappa).toBeCloseTo(1 / 3, 9);
    expect(s.krippendorffs_alpha).toBeCloseTo(0.2909090909090909, 9);
    expect(s.percent_agreement).toBeCloseTo(8 / 13, 9);
    expect(s.cohens_kappa).toBeNull();
    const pair = (p: Client, q: Client) => s.pairwise[[ids[p.email], ids[q.email]].sort().join("::")];
    expect(pair(a, b)).toBeCloseTo(1 / 3, 9);
    expect(pair(a, c)).toBeCloseTo(0.5, 9);
    expect(pair(b, c)).toBeCloseTo(0.2, 9);
    expect(s.per_category[X]).toBeCloseTo(8 / 13, 9);
    expect(s.per_category[Y]).toBeCloseTo(8 / 12, 9);
    expect(s.per_category[Z]).toBe(0);
    expect(s.confusion_matrix[X]).toEqual({ [X]: 4, [Y]: 4, [Z]: 1 });

    const latest = (await owner.get(P("/irr/latest"))).json;
    expect(latest.snapshot_id).toBe(s.snapshot_id);
    expect(latest.fleiss_kappa).toBeCloseTo(1 / 3, 9);
    expect(JSON.parse(latest.per_category_json)[Y]).toBeCloseTo(8 / 12, 9);
    expect((await owner.get(P("/irr/per-category"))).json.per_category[X]).toBeCloseTo(8 / 13, 9);
    expect((await owner.get(P("/irr/confusion-matrix"))).json.confusion_matrix[Z]).toEqual({ [X]: 1, [Y]: 0, [Z]: 0 });
    expect(Object.keys((await a.get(P("/irr/pairwise"))).json.pairwise)).toHaveLength(3);
    expect((await owner.get(P("/irr/history"))).json.snapshots.length).toBe(1);
    expect((await owner.get(P("/irr/drill"))).json.low_agreement_categories).toEqual([Z]);
    expect((await owner.get(P("/irr/drill?max_agreement=0.62"))).json.low_agreement_categories).toEqual([Z, X]);
  });

  it("the improvement hints are rule-based, derived from the snapshot, and stored nowhere else", async () => {
    const before = (await owner.get(P("/messages"))).json.messages.length;
    const r = (await owner.post(P("/irr/ai-suggest"))).json;
    expect(r.source).toBe("rule_based");
    expect(r.suggestion).toMatch(new RegExp(`^${Z}: specific agreement 0%; most often coded differently as ${X} \\(1×\\)`));
    expect(r.suggestion).not.toMatch(/Detected low agreement across several labels/);
    expect((await owner.get(P("/messages"))).json.messages.length).toBe(before);
  });
});

describe("conflicts between coders", () => {
  let conflictId: string;
  it("detection finds exactly the H1 items with differing labels, once", async () => {
    expect((await owner.post(P("/conflicts/detect"))).json.created).toBe(3);
    expect((await owner.post(P("/conflicts/detect"))).json.created).toBe(0);
    const list = (await owner.get(P("/conflicts"))).json.conflicts as any[];
    expect(list.map((x) => x.item_id).sort()).toEqual([items[1], items[3], items[4]].sort());
    conflictId = list.find((x) => x.item_id === items[1]).conflict_id;
    expect(JSON.parse((await a.get(P(`/conflicts/${conflictId}`))).json.conflict.labels_json)).toEqual({ [ids[a.email]]: X, [ids[b.email]]: Y, [ids[c.email]]: X });
    expect((await owner.get(P("/conflicts/conf_missing"))).status).toBe(404);
    expect((await outsider.get(P("/conflicts"))).status).toBe(403);
  });
  it("resolution needs the right role and a code from the coding scheme; reopen clears it", async () => {
    expect((await a.post(P(`/conflicts/${conflictId}/resolve`), { resolved_label: X })).status).toBe(403);
    expect((await owner.post(P(`/conflicts/${conflictId}/resolve`), { resolved_label: "NOT_A_CODE" })).json.error).toBe("invalid_label");
    expect((await owner.post(P(`/conflicts/${conflictId}/resolve`), {})).status).toBe(400);
    expect((await owner.post(P("/conflicts/conf_missing/resolve"), { resolved_label: X })).status).toBe(404);
    expect((await owner.post(P(`/conflicts/${conflictId}/resolve`), { resolved_label: X, resolution_note: "majority" })).status).toBe(200);
    expect((await owner.get(P(`/conflicts/${conflictId}`))).json.conflict).toMatchObject({ status: "resolved", resolved_label: X, resolution_note: "majority" });
    expect((await a.post(P(`/conflicts/${conflictId}/reopen`))).status).toBe(403);
    expect((await owner.post(P("/conflicts/conf_missing/reopen"))).status).toBe(404);
    expect((await owner.post(P(`/conflicts/${conflictId}/reopen`))).status).toBe(200);
    expect((await owner.get(P(`/conflicts/${conflictId}`))).json.conflict).toMatchObject({ status: "open", resolved_label: null });
    let audited = false;
    for (let i = 0; i < 20 && !audited; i++) {
      audited = ((await owner.get(P("/audit-log"))).json.entries as any[]).some((e) => e.action === "conflict.resolve" && e.resource_id === conflictId);
      if (!audited) await new Promise((r) => setTimeout(r, 100));
    }
    expect(audited).toBe(true);
  });
  it("messages attach to items and conflicts; system-looking messages and bad bodies are refused", async () => {
    expect((await a.post(P("/messages"), { content: "about item two", item_id: items[1] })).status).toBe(200);
    expect((await b.post(P("/messages"), { content: "about the conflict", conflict_id: conflictId, message_type: "chat" })).status).toBe(200);
    expect((await a.get(P(`/messages/item/${items[1]}`))).json.messages.map((m: any) => m.content)).toEqual(["about item two"]);
    expect((await a.get(P(`/messages/conflict/${conflictId}`))).json.messages.map((m: any) => m.content)).toEqual(["about the conflict"]);
    expect((await a.post(P("/messages"), { content: "I am the system", message_type: "system" })).json.error).toBe("invalid_message_type");
    expect((await a.post(P("/messages"), { content: "AI says", message_type: "suggestion" })).status).toBe(400);
    expect((await a.post(P("/messages"), { content: "   " })).status).toBe(400);
    expect((await raw(a, "POST", P("/messages"), "{not json")).status).toBe(400);
    expect((await outsider.post(P("/messages"), { content: "hi" })).status).toBe(403);
  });
});

describe("notifications, presence and survey", () => {
  it("a mention notifies the mentioned member, who can mark it read", async () => {
    expect((await owner.post(P("/messages"), { content: `please look @${a.email}` })).status).toBe(200);
    let mention: any;
    for (let i = 0; i < 20 && !mention; i++) {
      mention = ((await a.get(P("/notifications"))).json.notifications as any[]).find((n) => n.type === "mention");
      if (!mention) await new Promise((r) => setTimeout(r, 100));
    }
    expect(mention).toBeTruthy();
    expect((await raw(a, "POST", P("/notifications/read"), "{")).status).toBe(400);
    expect((await a.post(P("/notifications/read"), { ids: [mention.notification_id] })).status).toBe(200);
    expect(((await a.get(P("/notifications"))).json.notifications as any[]).find((n) => n.notification_id === mention.notification_id).is_read).toBe(1);
    expect((await a.post(P("/notifications/read"), {})).status).toBe(200);
    expect(((await a.get(P("/notifications"))).json.notifications as any[]).every((n) => n.is_read === 1)).toBe(true);
  });
  it("the live message and notification streams are closed to non-members", async () => {
    for (const path of ["/messages/stream", "/notifications/stream"]) expect((await outsider.get(P(path))).status).toBe(403);
  });
  it("presence lists members seen in the last two minutes", async () => {
    expect((await b.post(P("/presence"), { item_id: items[0] })).status).toBe(200);
    const online = (await a.get(P("/presence"))).json.online as any[];
    expect(online.find((x) => x.user_id === ids[b.email])).toMatchObject({ item_id: items[0] });
    expect((await outsider.get(P("/presence"))).status).toBe(403);
  });
  it("each member keeps one survey response; only managers can list all", async () => {
    expect((await a.get(P("/survey/my"))).json.response).toBeNull();
    expect((await raw(a, "POST", P("/survey/submit"), "nope")).status).toBe(400);
    expect((await a.post(P("/survey/submit"), { likert: { q1: 4 }, mc_answer: "b", open_q1: "fine" })).status).toBe(200);
    expect((await a.post(P("/survey/submit"), { likert: { q1: 5 }, open_q1: "better" })).status).toBe(200);
    const mine = (await a.get(P("/survey/my"))).json.response;
    expect(JSON.parse(mine.likert_json)).toEqual({ q1: 5 });
    expect(mine.open_q1).toBe("better");
    expect((await a.get(P("/survey/all"))).status).toBe(403);
    expect((await owner.get(P("/survey/all"))).json.responses).toHaveLength(1);
  });
});

describe("span annotations", () => {
  it("validates item, label and offsets against the item's text", async () => {
    expect((await a.get(P("/span-annotations"))).status).toBe(400);
    expect((await a.post(P("/span-annotations"), { item_id: items[2], start_offset: 0, end_offset: 3, label: Y })).status).toBe(200);
    expect((await a.post(P("/span-annotations"), { item_id: items[2], start_offset: 0, end_offset: 3, label: "NOPE" })).json.error).toBe("invalid_label");
    expect((await a.post(P("/span-annotations"), { item_id: items[2], start_offset: 3, end_offset: 3, label: Y })).json.error).toBe("invalid_offsets");
    expect((await a.post(P("/span-annotations"), { item_id: items[2], start_offset: 0, end_offset: 99, label: Y })).json.error).toBe("invalid_offsets");
    expect((await a.post(P("/span-annotations"), { item_id: items[2], start_offset: -1, end_offset: 2, label: Y })).json.error).toBe("invalid_offsets");
    const other = await project(["elsewhere"]);
    expect((await a.post(P("/span-annotations"), { item_id: other.items[0], start_offset: 0, end_offset: 2, label: Y })).json.error).toBe("item_not_found");
    const spans = (await b.get(P(`/span-annotations?item_id=${items[2]}`))).json.spans as any[];
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ start_offset: 0, end_offset: 3, label: Y, user_id: ids[a.email] });
    expect((await outsider.post(P("/span-annotations"), { item_id: items[2], start_offset: 0, end_offset: 3, label: Y })).status).toBe(403);
  });
});

describe("progress, statistics and analytics", () => {
  it("progress and per-member counts are manager-only and match what was labelled", async () => {
    expect((await a.get(P("/assignments/progress"))).status).toBe(403);
    expect((await a.get(P("/stats/per-member"))).status).toBe(403);
    const progress = Object.fromEntries(((await owner.get(P("/assignments/progress"))).json.progress as any[]).map((r) => [r.user_id, [r.done, r.total]]));
    expect(progress[ids[a.email]]).toEqual([5, 5]);
    expect(progress[ids[c.email]]).toEqual([4, 5]);
    const per = Object.fromEntries(((await owner.get(P("/stats/per-member"))).json.members as any[]).map((r) => [r.user_id, r.labeled]));
    expect([per[ids[a.email]], per[ids[b.email]], per[ids[c.email]]]).toEqual([5, 5, 4]);
  });
  it("analytics count the Phase-1 labels and give no time estimate without timing data", async () => {
    const prod = Object.fromEntries(((await owner.get(P("/analytics/productivity"))).json.per_user as any[]).map((r) => [r.user_id, r.labels]));
    expect(prod[ids[c.email]]).toBe(4);
    const evo = (await owner.get(P("/analytics/phase-evolution"))).json.by_phase as any[];
    expect(evo.every((r) => r.phase === "normal")).toBe(true);
    expect(evo.reduce((s, r) => s + r.cnt, 0)).toBe(14);
    const eta = (await owner.get(P("/analytics/eta"))).json;
    expect(eta.completed_assignments).toBe(14);
    expect(eta.todo_assignments).toBe(6);
    const fresh = await project(["a", "b"]);
    const none = (await owner.get(`/api/projects/${fresh.id}/analytics/eta`)).json;
    expect(none).toEqual({ todo_assignments: 2, completed_assignments: 0, estimated_hours_remaining: null });
    expect((await outsider.get(P("/analytics/eta"))).status).toBe(403);
  });
  it("coding-scheme history keeps every version, newest first", async () => {
    const next = [...CODES, { code: "OTHER", description: "added" }];
    expect((await a.post(P("/coding-scheme"), { labels: next })).status).toBe(403);
    expect((await owner.post(P("/coding-scheme"), { labels: next, change_note: "add OTHER" })).status).toBe(200);
    const hist = (await a.get(P("/coding-scheme/history"))).json.history as any[];
    expect(hist.map((h) => h.version)).toEqual([2, 1]);
    expect(JSON.parse(hist[0].labels_json).map((l: any) => l.code)).toContain("OTHER");
  });
});

describe("webhooks", () => {
  it("are manager-only, https to a public host, and do not echo the secret", async () => {
    const w = await project(["w"], [a]);
    const W = (p: string) => `/api/projects/${w.id}${p}`;
    expect((await a.post(W("/webhooks"), { url: "https://example.org/hook" })).status).toBe(403);
    expect((await a.get(W("/webhooks"))).status).toBe(403);
    for (const url of ["http://example.org/hook", "https://localhost/hook", "https://127.0.0.1/x", "https://192.168.1.4/x", "not a url"]) {
      expect((await owner.post(W("/webhooks"), { url })).json.error).toBe("invalid_webhook_url");
    }
    const made = await owner.post(W("/webhooks"), { url: "https://example.org/hook", secret: "shared-secret-value", events: ["conflict.detected"] });
    expect(made.status).toBe(200);
    const list = await owner.get(W("/webhooks"));
    expect(list.json.webhooks.map((x: any) => x.webhook_id)).toEqual([made.json.webhook_id]);
    expect(list.text).not.toContain("shared-secret-value");
    expect((await a.call("DELETE", W(`/webhooks/${made.json.webhook_id}`))).status).toBe(403);
    expect((await owner.call("DELETE", W(`/webhooks/${made.json.webhook_id}`))).status).toBe(200);
    expect((await owner.get(W("/webhooks"))).json.webhooks).toEqual([]);
  });
});

describe("language-model helpers and retired endpoints", () => {
  it("llm/ping reports which providers are configured without revealing any key", async () => {
    const r = await a.post("/api/llm/ping");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ custom: true, mock: true });
    expect(typeof r.json.qwen).toBe("boolean");
    expect(r.text).not.toMatch(/stub-key|sk-/);
  });
  it("codebook suggestion is manager-only and reports provider failures instead of an empty success", async () => {
    expect((await a.post(P("/ai/suggest-codebook"))).status).toBe(403);
    const ok = await owner.post(P("/ai/suggest-codebook"), { sample_limit: 5 });
    expect(ok.status).toBe(200);
    expect(ok.json.labels.map((l: any) => l.code)).toEqual(["STUB_PRAISE", "STUB_CRITIQUE"]);
    const empty = await newProject(owner, "empty " + uniq());
    expect((await owner.post(`/api/projects/${empty}/ai/suggest-codebook`)).json.error).toBe("no_data_items");
    const prose = await project(["[[NOCODES]] text"]);
    const p2 = await owner.post(`/api/projects/${prose.id}/ai/suggest-codebook`);
    expect(p2.status).toBe(502);
    expect(p2.json.error).toBe("llm_unparseable");
    const down = await project(["[[500]] text"]);
    const p3 = await owner.post(`/api/projects/${down.id}/ai/suggest-codebook`);
    expect(p3.status).toBe(503);
    expect(p3.json.error).toBe("llm_unavailable");
    expect(p3.text).not.toMatch(/stack trace/);
  });
  it("the pre-E1 llm/run, llm/run-batch and llm/accept answer 410 with the replacement", async () => {
    for (const path of ["/llm/run", "/llm/run-batch", "/llm/accept"]) {
      const r = await owner.post(P(path), { item_id: items[0] });
      expect(r.status).toBe(410);
      expect(r.json.replaced_by).toBe("/api/projects/:id/phase2/");
    }
  });
});

describe("source ids from the uploaded file", () => {
  it("the export and the coding page carry the file's id column, so rows can be joined back to the file", async () => {
    const units = (await owner.get(P("/export/provenance?table=units&format=json"))).json.records as any[];
    const byItem = new Map(units.map((r) => [r.item_id, r.source_id]));
    expect(items.map((i) => byItem.get(i))).toEqual(["u1", "u2", "u3", "u4", "u5"]);
    const csv = (await owner.get(P("/export/provenance?table=units&format=csv"))).text;
    expect(csv.split("\n")[0].split(",")).toContain("source_id");
    const fresh = await project(["x", "y"], [a]);
    expect((await a.get(`/api/projects/${fresh.id}/labeling/next`)).json.item.source_id).toBe("u1");
  });
  it("no id is invented when the file has none or its ids are not unique", async () => {
    for (const csv of ["text\nalpha\nbeta", "id,text\nd1,alpha\nd1,beta", "id,text\nd1,alpha\n,beta"]) {
      const id = await newProject(owner, "noid " + uniq());
      const imp = await importFile(owner, id, new TextEncoder().encode(csv), "csv");
      if (imp.proc?.status !== 200) continue;
      await owner.post(`/api/projects/${id}/assignments/generate`);
      expect((await owner.get(`/api/projects/${id}/labeling/next`)).json.item.source_id ?? null).toBeNull();
    }
  });
});

describe("survey import", () => {
  it("is manager-only and never uses a deployment-wide token (the server has one set)", async () => {
    expect((await a.post(P("/integrations/survey-import"), { provider: "qualtrics", survey_id: "SV_x", api_token: "t" })).status).toBe(403);
    for (const provider of ["qualtrics", "surveymonkey"]) {
      const r = await owner.post(P("/integrations/survey-import"), { provider, survey_id: "SV_x" });
      expect(r.status).toBe(400);
      expect(r.json.error).toBe("missing_api_token");
    }
    expect((await owner.post(P("/integrations/survey-import"), { provider: "qualtrics", api_token: "t" })).json.error).toBe("missing_survey_id");
    expect((await owner.post(P("/integrations/survey-import"), { provider: "other", api_token: "t" })).json.error).toBe("unknown_provider");
  });
});

describe("removing a member", () => {
  it("is manager-only, never removes the owner, and keeps the member's labels", async () => {
    expect((await a.call("DELETE", P(`/members/${ids[c.email]}`))).status).toBe(403);
    expect((await owner.call("DELETE", P(`/members/${ids[owner.email]}`))).json.error).toBe("cannot_remove_owner");
    expect((await owner.call("DELETE", P(`/members/${ids[outsider.email] ?? "user_not_here"}`))).status).toBe(404);
    expect((await owner.call("DELETE", P(`/members/${ids[c.email]}`))).status).toBe(200);
    expect((await c.get(P(""))).status).toBe(403);
    expect(((await owner.get(P("/members"))).json.members as any[]).map((m) => m.user_id)).not.toContain(ids[c.email]);
    const again = (await owner.post(P("/irr/calculate"))).json;
    expect(again.fleiss_kappa).toBeCloseTo(1 / 3, 9);
    expect(((await owner.get(P("/audit-log"))).json.entries as any[]).some((e) => e.action === "member.remove" && e.resource_id === ids[c.email])).toBe(true);
  });
});
