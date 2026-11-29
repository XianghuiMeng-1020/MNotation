import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const STATE = process.env.IT_STATE_DIR;
// async on purpose: a synchronous child process blocks vitest's worker long enough to trip its RPC timeout
async function d1(sql: string): Promise<{ ok: boolean; out: string }> {
  try {
    const r = await run("npx", ["wrangler", "d1", "execute", "mnotation_db", "--local", "--persist-to", STATE!, "--command", sql, "--json"], { encoding: "utf8" });
    return { ok: true, out: r.stdout };
  } catch (e: any) { return { ok: false, out: String(e.stdout ?? "") + String(e.stderr ?? "") }; }
}
async function rows(sql: string) { const r = await d1(sql); expect(r.ok, r.out).toBe(true); return JSON.parse(r.out)[0].results as any[]; }
const first = async (sql: string) => (await rows(sql))[0];

describe.skipIf(!STATE)("database-level provenance protection (run against the state left by the integration run)", () => {
  it("test data exists to attack", async () => {
    expect((await first("SELECT COUNT(*) n FROM h2_decisions")).n).toBeGreaterThan(5);
  });
  it("H1, A and H2 rows cannot be updated or deleted while their project exists", async () => {
    const { project_id } = await first("SELECT project_id FROM h2_decisions LIMIT 1");
    const { item_id } = await first(`SELECT item_id FROM h2_decisions WHERE project_id='${project_id}' LIMIT 1`);
    for (const sql of [
      `UPDATE manual_labels SET label='ZZZ' WHERE project_id='${project_id}' AND item_id='${item_id}'`,
      `DELETE FROM manual_labels WHERE project_id='${project_id}' AND item_id='${item_id}'`,
      `UPDATE h2_decisions SET final_label='ZZZ' WHERE project_id='${project_id}'`,
      `DELETE FROM h2_decisions WHERE project_id='${project_id}'`,
      `UPDATE ai_proposals SET proposed_label='ZZZ' WHERE project_id='${project_id}'`,
      `DELETE FROM ai_proposals WHERE project_id='${project_id}'`
    ]) {
      const r = await d1(sql);
      expect(r.ok, sql).toBe(false);
      expect(r.out, sql).toContain("PROVENANCE_VIOLATION");
    }
    expect((await first(`SELECT COUNT(*) n FROM h2_decisions WHERE project_id='${project_id}'`)).n).toBeGreaterThan(0);
  });
  it("CHECK constraints reject inconsistent interaction records", async () => {
    const h = await first("SELECT * FROM h2_decisions LIMIT 1");
    const cols = Object.keys(h);
    const ins = (over: Record<string, unknown>) => {
      const v = { ...h, decision_id: "dec_probe_" + Math.random().toString(36).slice(2), item_id: "probe_" + Math.random().toString(36).slice(2), ...over };
      const lit = (x: unknown) => (x === null || x === undefined ? "NULL" : typeof x === "number" ? String(x) : `'${String(x).replace(/'/g, "''")}'`);
      return d1(`INSERT INTO h2_decisions(${cols.join(",")}) VALUES(${cols.map((c) => lit((v as any)[c])).join(",")})`);
    };
    expect((await ins({ interaction_type: "override", final_label: h.proposed_label })).ok).toBe(false); // override must differ from A
    expect((await ins({ interaction_type: "accept", final_label: h.proposed_label + "_x" })).ok).toBe(false); // accept must equal A
    expect((await ins({ interaction_type: "teleport" })).ok).toBe(false);
    expect((await ins({ human_confidence: 9 })).ok).toBe(false);
  });
  it("deleted projects leave no orphaned child rows", async () => {
    for (const t of ["h2_decisions", "ai_proposals", "manual_labels", "data_items", "datasets", "project_members", "assignments", "bulk_accept_batches", "coding_schemes"]) {
      expect((await first(`SELECT COUNT(*) n FROM ${t} WHERE project_id NOT IN (SELECT project_id FROM projects)`)).n, t).toBe(0);
    }
  });
});

describe.skipIf(!STATE)("0016 protections and deletion tombstones", () => {
  it("H1 rows of an AI-exposed participant cannot be updated or deleted", async () => {
    const e = await first("SELECT project_id, user_id FROM ai_exposures LIMIT 1");
    expect(e).toBeTruthy();
    for (const sql of [
      `UPDATE manual_labels SET label='ZZZ' WHERE project_id='${e.project_id}' AND user_id='${e.user_id}'`,
      `DELETE FROM manual_labels WHERE project_id='${e.project_id}' AND user_id='${e.user_id}'`,
      `UPDATE ai_exposures SET first_exposed_at='1970' WHERE project_id='${e.project_id}'`,
      `DELETE FROM ai_exposures WHERE project_id='${e.project_id}'`
    ]) {
      const r = await d1(sql);
      expect(r.ok, sql).toBe(false);
      expect(r.out).toContain("PROVENANCE_VIOLATION");
    }
  });
  it("re-annotations are immutable", async () => {
    const r = await first("SELECT project_id FROM reannotations LIMIT 1");
    if (!r) return; // only present when the ED-AL integration tests ran
    expect((await d1(`UPDATE reannotations SET label='ZZZ' WHERE project_id='${r.project_id}'`)).ok).toBe(false);
    expect((await d1(`DELETE FROM reannotations WHERE project_id='${r.project_id}'`)).ok).toBe(false);
  });
  it("authorized deletions left content-free tombstones", async () => {
    const t = await rows("SELECT * FROM project_deletions");
    expect(t.length).toBeGreaterThan(0);
    expect(Object.keys(t[0]).sort()).toEqual(["bulk_batch_count", "deleted_at", "deleted_by_user_id", "h1_count", "h2_count", "project_id", "proposal_count", "provenance_schema", "reannotation_count"]);
    expect(t.some((x) => x.h2_count >= 1)).toBe(true);
  });
  it("orphan check also covers the 0016 tables", async () => {
    for (const tb of ["ai_exposures", "al_selections", "reannotations"]) expect((await first(`SELECT COUNT(*) n FROM ${tb} WHERE project_id NOT IN (SELECT project_id FROM projects)`)).n, tb).toBe(0);
  });
});
