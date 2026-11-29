import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";

const STATE = process.env.IT_STATE_DIR;
function d1(sql: string): { ok: boolean; out: string } {
  try {
    return { ok: true, out: execFileSync("npx", ["wrangler", "d1", "execute", "mnotation_db", "--local", "--persist-to", STATE!, "--command", sql, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e: any) { return { ok: false, out: String(e.stdout ?? "") + String(e.stderr ?? "") }; }
}
const rows = (sql: string) => { const r = d1(sql); expect(r.ok, r.out).toBe(true); return JSON.parse(r.out)[0].results as any[]; };

describe.skipIf(!STATE)("database-level provenance protection (run against the state left by the integration run)", () => {
  it("test data exists to attack", () => {
    expect(rows("SELECT COUNT(*) n FROM h2_decisions")[0].n).toBeGreaterThan(5);
  });
  it("H1, A and H2 rows cannot be updated or deleted while their project exists", () => {
    const { project_id } = rows("SELECT project_id FROM h2_decisions LIMIT 1")[0];
    const { item_id } = rows(`SELECT item_id FROM h2_decisions WHERE project_id='${project_id}' LIMIT 1`)[0];
    for (const sql of [
      `UPDATE manual_labels SET label='ZZZ' WHERE project_id='${project_id}' AND item_id='${item_id}'`,
      `DELETE FROM manual_labels WHERE project_id='${project_id}' AND item_id='${item_id}'`,
      `UPDATE h2_decisions SET final_label='ZZZ' WHERE project_id='${project_id}'`,
      `DELETE FROM h2_decisions WHERE project_id='${project_id}'`,
      `UPDATE ai_proposals SET proposed_label='ZZZ' WHERE project_id='${project_id}'`,
      `DELETE FROM ai_proposals WHERE project_id='${project_id}'`
    ]) {
      const r = d1(sql);
      expect(r.ok, sql).toBe(false);
      expect(r.out, sql).toContain("PROVENANCE_VIOLATION");
    }
    expect(rows(`SELECT COUNT(*) n FROM h2_decisions WHERE project_id='${project_id}'`)[0].n).toBeGreaterThan(0);
  });
  it("CHECK constraints reject inconsistent interaction records", () => {
    const h = rows("SELECT * FROM h2_decisions LIMIT 1")[0];
    const cols = Object.keys(h);
    const ins = (over: Record<string, unknown>) => {
      const v = { ...h, decision_id: "dec_probe_" + Math.random().toString(36).slice(2), item_id: "probe_" + Math.random().toString(36).slice(2), ...over };
      const lit = (x: unknown) => (x === null || x === undefined ? "NULL" : typeof x === "number" ? String(x) : `'${String(x).replace(/'/g, "''")}'`);
      return d1(`INSERT INTO h2_decisions(${cols.join(",")}) VALUES(${cols.map((c) => lit((v as any)[c])).join(",")})`);
    };
    expect(ins({ interaction_type: "override", final_label: h.proposed_label }).ok).toBe(false); // override must differ from A
    expect(ins({ interaction_type: "accept", final_label: h.proposed_label + "_x" }).ok).toBe(false); // accept must equal A
    expect(ins({ interaction_type: "teleport" }).ok).toBe(false);
    expect(ins({ human_confidence: 9 }).ok).toBe(false);
  });
  it("deleted projects leave no orphaned child rows", () => {
    for (const t of ["h2_decisions", "ai_proposals", "manual_labels", "data_items", "datasets", "project_members", "assignments", "bulk_accept_batches", "coding_schemes"]) {
      expect(rows(`SELECT COUNT(*) n FROM ${t} WHERE project_id NOT IN (SELECT project_id FROM projects)`)[0].n, t).toBe(0);
    }
  });
});
