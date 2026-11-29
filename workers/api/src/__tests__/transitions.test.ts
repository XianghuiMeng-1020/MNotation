import { describe, expect, it } from "vitest";
import { classifyTransition, cohensKappa, TRANSITION_CATEGORIES } from "../transitions";

const L = ["X", "Y", "Z"];

/** Independent oracle written as an explicit truth table, deliberately different from the implementation. */
function oracle(h1: string, a: string, h2: string): number {
  const key = `${h1 === a ? "E" : "N"}${h2 === a ? "A" : "-"}${h2 === h1 ? "H" : "-"}`;
  const table: Record<string, number> = {
    "EAH": 1, // H1=A, H2=A (=H1)
    "E--": 5, // H1=A, H2 differs
    "NA-": 2, // H1!=A, H2=A
    "N-H": 3, // H1!=A, H2=H1
    "N--": 4  // H1!=A, H2 is a third label
  };
  const v = table[key];
  if (v === undefined) throw new Error(`impossible relation ${key}`);
  return v;
}

describe("five transition categories (G08)", () => {
  const all: Array<[string, string, string]> = [];
  for (const h1 of L) for (const a of L) for (const h2 of L) all.push([h1, a, h2]);

  it("covers all 27 equality patterns and matches the independent oracle", () => {
    expect(all).toHaveLength(27);
    for (const [h1, a, h2] of all) {
      const r = classifyTransition(h1, a, h2);
      expect(r.code, `${h1},${a},${h2}`).toBe(oracle(h1, a, h2));
    }
  });
  it("is exhaustive and mutually exclusive with the expected cell counts (3/6/6/6/6)", () => {
    const counts = new Map<string, number>();
    for (const [h1, a, h2] of all) {
      const r = classifyTransition(h1, a, h2);
      expect(r.category).not.toBeNull();
      counts.set(r.category as string, (counts.get(r.category as string) ?? 0) + 1);
    }
    expect([...TRANSITION_CATEGORIES].map((c) => counts.get(c))).toEqual([3, 6, 6, 6, 6]);
  });
  it("H2 = A is never conflated with 'accepted' semantics: categories only depend on label equality", () => {
    expect(classifyTransition("X", "X", "X").category).toBe("initial_agreement_retained");
    expect(classifyTransition("X", "Y", "Y").category).toBe("alignment_after_disagreement");
    expect(classifyTransition("X", "Y", "X").category).toBe("initial_human_label_retained");
    expect(classifyTransition("X", "Y", "Z").category).toBe("alternative_label_selected");
    expect(classifyTransition("X", "X", "Y").category).toBe("departure_after_agreement");
  });
  it("incomplete triples are never classified", () => {
    for (const bad of [null, undefined, "", "  "]) {
      expect(classifyTransition(bad, "X", "X")).toMatchObject({ category: null, reason: "missing_h1" });
      expect(classifyTransition("X", bad, "X")).toMatchObject({ category: null, reason: "missing_ai_proposal" });
      expect(classifyTransition("X", "X", bad)).toMatchObject({ category: null, reason: "missing_h2" });
    }
  });
  it("labels are case-sensitive exact strings (no silent normalisation)", () => {
    expect(classifyTransition("pos", "POS", "POS").category).toBe("alignment_after_disagreement");
  });
});

describe("cohensKappa", () => {
  it("perfect agreement with variation = 1", () => {
    expect(cohensKappa([["A", "A"], ["B", "B"]]).kappa).toBe(1);
  });
  it("known textbook example", () => {
    // 20 A/A, 5 A/B, 10 B/A, 15 B/B -> po=.70, pe=.50, kappa=.40
    const pairs: Array<[string, string]> = [
      ...Array(20).fill(["A", "A"]), ...Array(5).fill(["A", "B"]), ...Array(10).fill(["B", "A"]), ...Array(15).fill(["B", "B"])
    ];
    const r = cohensKappa(pairs);
    expect(r.n).toBe(50);
    expect(r.observed).toBeCloseTo(0.7, 10);
    expect(r.expected).toBeCloseTo(0.5, 10);
    expect(r.kappa).toBeCloseTo(0.4, 10);
  });
  it("undefined (null) when n=0 or chance agreement is 1", () => {
    expect(cohensKappa([]).kappa).toBeNull();
    expect(cohensKappa([["A", "A"], ["A", "A"]]).kappa).toBeNull();
  });
  it("can be negative", () => {
    expect(cohensKappa([["A", "B"], ["B", "A"]]).kappa).toBeLessThan(0);
  });
});
