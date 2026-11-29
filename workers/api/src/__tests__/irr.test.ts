import { describe, expect, it } from "vitest";
import { agreementHints, buildIrrSummary, cohensKappa, confusionCounts, fleissKappa, krippendorffsAlphaNominal, percentAgreement, perCategoryAgreement } from "../irr";

// Expected coefficients were computed independently with statsmodels 0.14 (fleiss_kappa), scikit-learn 1.8 (cohen_kappa_score)
// and the `krippendorff` package (alpha, nominal) on the same table; category agreement and confusion counts by hand.
const matrix: Array<{ itemId: string; labels: Record<string, string> }> = [
  { itemId: "i1", labels: { A: "X", B: "X", C: "X" } },
  { itemId: "i2", labels: { A: "X", B: "Y", C: "X" } },
  { itemId: "i3", labels: { A: "Y", B: "Y", C: "Y" } },
  { itemId: "i4", labels: { A: "Y", B: "Y", C: "X" } },
  { itemId: "i5", labels: { A: "Z", B: "X" } }
];

describe("inter-rater reliability", () => {
  it("matches reference implementations", () => {
    expect(fleissKappa(matrix)).toBeCloseTo(1 / 3, 10);
    expect(krippendorffsAlphaNominal(matrix)).toBeCloseTo(0.2909090909090909, 10);
    expect(percentAgreement(matrix)).toBeCloseTo(8 / 13, 10);
    const s = buildIrrSummary(matrix);
    expect(s.pairwise["A::B"]).toBeCloseTo(1 / 3, 10);
    expect(s.pairwise["A::C"]).toBeCloseTo(0.5, 10);
    expect(s.pairwise["B::C"]).toBeCloseTo(0.2, 10);
    expect(s.cohens_kappa).toBeNull();
    expect(s.total_items).toBe(5);
    expect(s.overlapping_items).toBe(5);
  });

  it("computes category-specific agreement and a symmetric confusion table", () => {
    const per = perCategoryAgreement(matrix);
    expect(per.X).toBeCloseTo(8 / 13, 10);
    expect(per.Y).toBeCloseTo(8 / 12, 10);
    expect(per.Z).toBe(0);
    expect(confusionCounts(matrix)).toEqual({
      X: { X: 4, Y: 4, Z: 1 },
      Y: { X: 4, Y: 4, Z: 0 },
      Z: { X: 1, Y: 0, Z: 0 }
    });
  });

  it("reports undefined coefficients as null rather than 0 or 1", () => {
    const allSame = [{ itemId: "a", labels: { A: "X", B: "X" } }, { itemId: "b", labels: { A: "X", B: "X" } }];
    expect(fleissKappa(allSame)).toBeNull();
    expect(cohensKappa(["X", "X"], ["X", "X"])).toBeNull();
    expect(krippendorffsAlphaNominal(allSame)).toBeNull();
    expect(percentAgreement(allSame)).toBe(1);
    expect(percentAgreement([])).toBeNull();
    expect(fleissKappa([])).toBeNull();
    expect(cohensKappa([], [])).toBeNull();
    const two = buildIrrSummary([{ itemId: "a", labels: { A: "X", B: "Y" } }, { itemId: "b", labels: { A: "Y", B: "Y" } }]);
    expect(two.cohens_kappa).toBe(two.pairwise["A::B"]);
  });

  it("derives hints only from the numbers and names the categories most often confused", () => {
    const hints = agreementHints(buildIrrSummary(matrix));
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatch(/^Z: specific agreement 0%; most often coded differently as X \(1×\)/);
    expect(agreementHints(buildIrrSummary([{ itemId: "a", labels: { A: "X", B: "X" } }]))).toEqual([]);
  });
});
