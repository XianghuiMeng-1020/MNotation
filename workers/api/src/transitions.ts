/**
 * The five mutually exclusive, exhaustive transition categories for COMPLETE (H1, A, H2) triples.
 *
 *   1 initial_agreement_retained        H1 = A  and H2 = A  (= H1)
 *   2 alignment_after_disagreement      H1 != A and H2 = A
 *   3 initial_human_label_retained      H1 != A and H2 = H1
 *   4 alternative_label_selected        H1 != A and H2 not in {H1, A}
 *   5 departure_after_agreement         H1 = A  and H2 != H1
 *
 * Incomplete triples (any component missing/blank) are NEVER classified; they return
 * { category: null, reason }.  Labels are compared as exact, case-sensitive strings after no
 * transformation other than rejecting null/undefined/empty-after-trim.
 */
export const TRANSITION_CATEGORIES = [
  "initial_agreement_retained",
  "alignment_after_disagreement",
  "initial_human_label_retained",
  "alternative_label_selected",
  "departure_after_agreement"
] as const;
export type TransitionCategory = (typeof TRANSITION_CATEGORIES)[number];

export type TransitionResult =
  | { category: TransitionCategory; code: 1 | 2 | 3 | 4 | 5 }
  | { category: null; code: null; reason: "missing_h1" | "missing_ai_proposal" | "missing_h2" };

const present = (x: unknown): x is string => typeof x === "string" && x.trim() !== "";

export function classifyTransition(h1: unknown, a: unknown, h2: unknown): TransitionResult {
  if (!present(h1)) return { category: null, code: null, reason: "missing_h1" };
  if (!present(a)) return { category: null, code: null, reason: "missing_ai_proposal" };
  if (!present(h2)) return { category: null, code: null, reason: "missing_h2" };
  if (h1 === a) return h2 === a ? { category: TRANSITION_CATEGORIES[0], code: 1 } : { category: TRANSITION_CATEGORIES[4], code: 5 };
  if (h2 === a) return { category: TRANSITION_CATEGORIES[1], code: 2 };
  if (h2 === h1) return { category: TRANSITION_CATEGORIES[2], code: 3 };
  return { category: TRANSITION_CATEGORIES[3], code: 4 };
}

/** Cohen's kappa for paired labels; null when undefined (n=0 or expected agreement = 1). */
export function cohensKappa(pairs: Array<[string, string]>): { kappa: number | null; n: number; observed: number | null; expected: number | null } {
  const n = pairs.length;
  if (n === 0) return { kappa: null, n, observed: null, expected: null };
  const cats = new Set<string>();
  pairs.forEach(([x, y]) => { cats.add(x); cats.add(y); });
  const ax = new Map<string, number>(), ay = new Map<string, number>();
  let agree = 0;
  for (const [x, y] of pairs) {
    if (x === y) agree++;
    ax.set(x, (ax.get(x) ?? 0) + 1);
    ay.set(y, (ay.get(y) ?? 0) + 1);
  }
  const po = agree / n;
  let pe = 0;
  for (const c of cats) pe += ((ax.get(c) ?? 0) / n) * ((ay.get(c) ?? 0) / n);
  if (pe >= 1 - 1e-12) return { kappa: null, n, observed: po, expected: pe };
  return { kappa: (po - pe) / (1 - pe), n, observed: po, expected: pe };
}
