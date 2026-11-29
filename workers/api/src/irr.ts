/**
 * Agreement between human coders (inter-rater reliability) on Phase-1 labels.
 * Coefficients are null when they are undefined (no rater pair, or chance agreement = 1), never a stand-in 0 or 1.
 */
type ItemLabels = Record<string, string>;
type Matrix = Array<{ itemId: string; labels: ItemLabels }>;

function uniqueLabels(matrix: Matrix) {
  return Array.from(new Set(matrix.flatMap((m) => Object.values(m.labels))));
}

/** Share of agreeing rater pairs over all rater pairs on all items; null without any pair. */
export function percentAgreement(matrix: Matrix): number | null {
  let agree = 0;
  let total = 0;
  for (const row of matrix) {
    const v = Object.values(row.labels);
    for (let i = 0; i < v.length; i += 1) {
      for (let j = i + 1; j < v.length; j += 1) {
        total += 1;
        if (v[i] === v[j]) agree += 1;
      }
    }
  }
  return total ? agree / total : null;
}

export function cohensKappa(labelsA: string[], labelsB: string[]): number | null {
  const n = Math.min(labelsA.length, labelsB.length);
  if (!n) return null;
  const categories = Array.from(new Set([...labelsA.slice(0, n), ...labelsB.slice(0, n)]));
  let po = 0;
  const aCounts: Record<string, number> = {};
  const bCounts: Record<string, number> = {};
  for (let i = 0; i < n; i += 1) {
    const a = labelsA[i];
    const b = labelsB[i];
    if (a === b) po += 1;
    aCounts[a] = (aCounts[a] ?? 0) + 1;
    bCounts[b] = (bCounts[b] ?? 0) + 1;
  }
  po /= n;
  let pe = 0;
  for (const c of categories) pe += ((aCounts[c] ?? 0) / n) * ((bCounts[c] ?? 0) / n);
  if (pe >= 1 - 1e-12) return null;
  return (po - pe) / (1 - pe);
}

/** Fleiss' κ over the items rated by the maximal number of raters (the statistic assumes a constant number per item). */
export function fleissKappa(matrix: Matrix): number | null {
  if (!matrix.length) return null;
  const nRaters = Math.max(...matrix.map((m) => Object.keys(m.labels).length));
  if (nRaters < 2) return null;
  const rows = matrix.filter((m) => Object.keys(m.labels).length === nRaters);
  const labels = uniqueLabels(rows);
  const p: Record<string, number> = {};
  for (const l of labels) p[l] = 0;
  let pBar = 0;
  for (const row of rows) {
    const counts: Record<string, number> = {};
    for (const l of labels) counts[l] = 0;
    for (const l of Object.values(row.labels)) counts[l] += 1;
    let pi = 0;
    for (const l of labels) {
      p[l] += counts[l];
      pi += counts[l] * (counts[l] - 1);
    }
    pBar += pi / (nRaters * (nRaters - 1));
  }
  pBar /= rows.length;
  let pE = 0;
  for (const l of labels) {
    const pj = p[l] / (rows.length * nRaters);
    pE += pj * pj;
  }
  if (pE >= 1 - 1e-12) return null;
  return (pBar - pE) / (1 - pE);
}

/** Krippendorff's α (nominal), any number of raters per item; items with a single rating are not pairable and are ignored. */
export function krippendorffsAlphaNominal(matrix: Matrix): number | null {
  const units = matrix.map((m) => Object.values(m.labels)).filter((a) => a.length > 1);
  if (!units.length) return null;
  const cats = Array.from(new Set(units.flat()));
  const o: Record<string, Record<string, number>> = {};
  for (const a of cats) { o[a] = {}; for (const b of cats) o[a][b] = 0; }
  for (const u of units) {
    const m = u.length;
    for (let i = 0; i < m; i += 1) for (let j = 0; j < m; j += 1) if (i !== j) o[u[i]][u[j]] += 1 / (m - 1);
  }
  const nc: Record<string, number> = {};
  for (const a of cats) nc[a] = cats.reduce((s, b) => s + o[a][b], 0);
  const n = cats.reduce((s, a) => s + nc[a], 0);
  if (n <= 1) return null;
  let dO = 0;
  let dE = 0;
  for (const a of cats) for (const b of cats) if (a !== b) { dO += o[a][b]; dE += nc[a] * nc[b]; }
  dE /= n - 1;
  if (dE === 0) return null;
  return 1 - dO / dE;
}

/**
 * Category-specific (positive) agreement: of all rater pairs on an item where at least one rater chose the category,
 * the share where both chose it — Σ n_ij(n_ij−1) / Σ n_ij(m_i−1). A proportion, not a κ; null when nobody used the category.
 */
export function perCategoryAgreement(matrix: Matrix): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const c of uniqueLabels(matrix)) {
    let num = 0;
    let den = 0;
    for (const row of matrix) {
      const v = Object.values(row.labels);
      if (v.length < 2) continue;
      const nij = v.filter((x) => x === c).length;
      num += nij * (nij - 1);
      den += nij * (v.length - 1);
    }
    out[c] = den ? num / den : null;
  }
  return out;
}

/** Symmetric count of label pairs over all rater pairs on all items: confusion[a][b] = how often one rater chose a and the other b. */
export function confusionCounts(matrix: Matrix): Record<string, Record<string, number>> {
  const cats = uniqueLabels(matrix).sort();
  const out: Record<string, Record<string, number>> = {};
  for (const a of cats) { out[a] = {}; for (const b of cats) out[a][b] = 0; }
  for (const row of matrix) {
    const v = Object.values(row.labels);
    for (let i = 0; i < v.length; i += 1) {
      for (let j = i + 1; j < v.length; j += 1) {
        out[v[i]][v[j]] += 1;
        if (v[i] !== v[j]) out[v[j]][v[i]] += 1;
      }
    }
  }
  return out;
}

export function buildIrrSummary(matrix: Matrix) {
  const pairs = new Map<string, Array<[string, string]>>();
  const coders = Array.from(new Set(matrix.flatMap((m) => Object.keys(m.labels)))).sort();
  for (let i = 0; i < coders.length; i += 1) {
    for (let j = i + 1; j < coders.length; j += 1) pairs.set(`${coders[i]}::${coders[j]}`, []);
  }
  for (const row of matrix) {
    for (let i = 0; i < coders.length; i += 1) {
      for (let j = i + 1; j < coders.length; j += 1) {
        const a = row.labels[coders[i]];
        const b = row.labels[coders[j]];
        if (a && b) pairs.get(`${coders[i]}::${coders[j]}`)?.push([a, b]);
      }
    }
  }
  const pairwise: Record<string, number | null> = {};
  for (const [k, entries] of pairs) if (entries.length) pairwise[k] = cohensKappa(entries.map((x) => x[0]), entries.map((x) => x[1]));
  const pairKeys = Object.keys(pairwise);
  return {
    total_items: matrix.length,
    overlapping_items: matrix.filter((m) => Object.keys(m.labels).length > 1).length,
    percent_agreement: percentAgreement(matrix),
    fleiss_kappa: fleissKappa(matrix),
    cohens_kappa: pairKeys.length === 1 ? pairwise[pairKeys[0]] : null,
    krippendorffs_alpha: krippendorffsAlphaNominal(matrix),
    pairwise,
    per_category: perCategoryAgreement(matrix),
    confusion_matrix: confusionCounts(matrix)
  };
}

/** Plain-language, rule-based reading of a summary (no model involved): the least-agreed categories and what they are confused with. */
export function agreementHints(summary: { per_category: Record<string, number | null>; confusion_matrix: Record<string, Record<string, number>> }, threshold = 0.6): string[] {
  const low = Object.entries(summary.per_category)
    .filter((e): e is [string, number] => e[1] != null && e[1] < threshold)
    .sort((a, b) => a[1] - b[1]);
  return low.map(([c, v]) => {
    const conf = Object.entries(summary.confusion_matrix[c] ?? {}).filter(([o, n]) => o !== c && n > 0).sort((a, b) => b[1] - a[1]);
    const with_ = conf.length ? `; most often coded differently as ${conf.slice(0, 2).map(([o, n]) => `${o} (${n}×)`).join(", ")}` : "";
    return `${c}: specific agreement ${(v * 100).toFixed(0)}%${with_}. Consider sharpening its definition and adding boundary examples.`;
  });
}
