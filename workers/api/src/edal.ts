/**
 * ED-AL v1 (Entropy + Diversity active learning) — pure, deterministic selection logic.
 *
 * Ported from the original MNotation V1 implementation (functions `tokenize`, `buildTfIdfVectors`,
 * `cosineDistance`, `kCenterGreedy`, `shannonEntropy` and the "selecting" step of `executeAlStep`).
 * The numerical definitions are unchanged:
 *   1. every candidate unit is labelled `sample_n` times by the model at temperature `temperature`;
 *   2. uncertainty = Shannon entropy of the sampled labels, normalised by log2(max(#codes, 2));
 *   3. the `top_h` most uncertain candidates are kept (stable sort, descending entropy);
 *   4. from those, `active_m` units are chosen by greedy k-center on TF-IDF cosine distance,
 *      starting at index (|seed| mod #top_h) of the entropy-ranked list.
 *
 * Intentional, documented differences from V1 (see docs/RE_ANNOTATION.md):
 *   - candidates are drawn with a SEEDED shuffle (V1 used ORDER BY RANDOM()), so a run is reproducible from (seed, params, data, labels);
 *   - failed or invalid model samples are EXCLUDED from the entropy (V1 counted them as a label called "UNKNOWN",
 *     which inflated entropy whenever a provider call failed). Excluded samples are reported.
 */

export function tokenize(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((t) => t.length > 1);
}

export function buildTfIdfVectors(texts: string[]): Map<string, number>[] {
  const tokenized = texts.map(tokenize);
  const df = new Map<string, number>();
  for (const tokens of tokenized) for (const term of new Set(tokens)) df.set(term, (df.get(term) ?? 0) + 1);
  const N = texts.length;
  return tokenized.map((tokens) => {
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    const vec = new Map<string, number>();
    for (const [term, freq] of tf) {
      const idf = Math.log((N + 1) / ((df.get(term) ?? 0) + 1));
      vec.set(term, (freq / Math.max(tokens.length, 1)) * idf);
    }
    return vec;
  });
}

export function cosineDistance(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0, normA = 0, normB = 0;
  for (const [term, val] of a) { dot += val * (b.get(term) ?? 0); normA += val * val; }
  for (const val of b.values()) normB += val * val;
  if (normA === 0 || normB === 0) return 1;
  return 1 - dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Greedy k-center. Returns ids in selection order (seed first). */
export function kCenterGreedy(items: { id: string; vec: Map<string, number> }[], m: number, seedIdx: number): string[] {
  if (m <= 0 || items.length === 0) return [];
  if (items.length <= m) return items.map((x) => x.id);
  const startIdx = Math.abs(Math.trunc(seedIdx)) % items.length;
  const order: number[] = [startIdx];
  const selected = new Set<number>([startIdx]);
  const minDist = items.map((_, i) => (i === startIdx ? 0 : cosineDistance(items[startIdx].vec, items[i].vec)));
  while (selected.size < Math.min(m, items.length)) {
    let best = -1;
    let bestDist = -1;
    for (let i = 0; i < items.length; i++) {
      if (selected.has(i)) continue;
      if (minDist[i] > bestDist) { bestDist = minDist[i]; best = i; }
    }
    if (best === -1) break;
    selected.add(best);
    order.push(best);
    for (let i = 0; i < items.length; i++) {
      if (selected.has(i)) continue;
      const d = cosineDistance(items[best].vec, items[i].vec);
      if (d < minDist[i]) minDist[i] = d;
    }
  }
  return order.map((i) => items[i].id);
}

export function shannonEntropy(labels: string[], numClasses: number): number {
  const n = labels.length;
  if (n === 0) return 0;
  const freq = new Map<string, number>();
  for (const l of labels) freq.set(l, (freq.get(l) ?? 0) + 1);
  let H = 0;
  for (const count of freq.values()) { const p = count / n; if (p > 0) H -= p * Math.log2(p); }
  const maxH = Math.log2(Math.max(numClasses, 2));
  return maxH > 0 ? H / maxH : 0;
}

/** mulberry32: small, well-known seeded PRNG (deterministic across runtimes). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded Fisher–Yates; returns a new array. */
export function seededShuffle<T>(arr: readonly T[], seed: number): T[] {
  const out = arr.slice();
  const rnd = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export type EdAlParams = { candidateK: number; topH: number; sampleN: number; activeM: number; temperature: number; seed: number };
export type EdAlBounds = { min: number; max: number; def: number };

export const ED_AL_LIMITS = {
  candidate_k: { min: 10, max: 500, def: 80 },
  top_h: { min: 5, max: 200, def: 40 },
  sample_n: { min: 1, max: 10, def: 3 },
  active_m: { min: 1, max: 200, def: 20 },
  temperature: { min: 0, max: 2, def: 0.7 },
  seed: { min: 0, max: 99999, def: 0 }
} as const;

/** Strict parameter validation: out-of-range or non-numeric values are errors, never silently clamped. */
export function parseEdAlParams(body: any, randomSeed: () => number): { ok: true; params: EdAlParams } | { ok: false; field: string; message: string } {
  const pick = (key: keyof typeof ED_AL_LIMITS, integer: boolean): { v: number } | { err: string } => {
    const lim = ED_AL_LIMITS[key];
    const raw = body?.[key];
    if (raw === undefined || raw === null || raw === "") return { v: key === "seed" ? randomSeed() : lim.def };
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) return { err: `${key} must be a number.` };
    if (integer && !Number.isInteger(n)) return { err: `${key} must be a whole number.` };
    if (n < lim.min || n > lim.max) return { err: `${key} must be between ${lim.min} and ${lim.max}.` };
    return { v: n };
  };
  const out: Record<string, number> = {};
  for (const [k, int] of [["candidate_k", true], ["top_h", true], ["sample_n", true], ["active_m", true], ["temperature", false], ["seed", true]] as const) {
    const r = pick(k, int);
    if ("err" in r) return { ok: false, field: k, message: r.err };
    out[k] = r.v;
  }
  if (out.active_m > out.top_h) return { ok: false, field: "active_m", message: "active_m (units to select) cannot exceed top_h (units kept after the entropy ranking)." };
  if (out.top_h > out.candidate_k) return { ok: false, field: "top_h", message: "top_h cannot exceed candidate_k." };
  return { ok: true, params: { candidateK: out.candidate_k, topH: out.top_h, sampleN: out.sample_n, activeM: out.active_m, temperature: out.temperature, seed: out.seed } };
}

export type Scored = { item_id: string; text: string; sampled: string[]; failed_samples: number; entropy: number };
export type Selection = Scored & { entropy_rank: number; in_top_h: boolean; selected: boolean; selection_rank: number | null };

/**
 * Pure selection step. `scored` must be in candidate order (used as the stable tie-break).
 * Candidates with no valid sample get entropy 0 (they are never preferred over a candidate with evidence).
 */
export function selectEdAl(scored: Scored[], params: Pick<EdAlParams, "topH" | "activeM" | "seed">): Selection[] {
  const ranked = scored.map((s, i) => ({ s, i })).sort((a, b) => (b.s.entropy - a.s.entropy) || (a.i - b.i)).map((x) => x.s);
  const top = ranked.slice(0, Math.min(params.topH, ranked.length));
  const vectors = buildTfIdfVectors(top.map((t) => t.text));
  const chosen = kCenterGreedy(top.map((t, i) => ({ id: t.item_id, vec: vectors[i] })), params.activeM, params.seed);
  const rank = new Map(chosen.map((id, i) => [id, i + 1] as const));
  const topSet = new Set(top.map((t) => t.item_id));
  return ranked.map((s, i) => ({ ...s, entropy_rank: i + 1, in_top_h: topSet.has(s.item_id), selected: rank.has(s.item_id), selection_rank: rank.get(s.item_id) ?? null }));
}
