import { describe, expect, it } from "vitest";
import { buildTfIdfVectors, cosineDistance, kCenterGreedy, mulberry32, parseEdAlParams, seededShuffle, selectEdAl, shannonEntropy, tokenize, type Scored } from "../edal";

const v = (o: Record<string, number>) => new Map(Object.entries(o));

describe("ED-AL primitives (hand-computed expectations)", () => {
  it("tokenize: lowercases, strips punctuation, drops 1-char tokens, keeps CJK", () => {
    expect(tokenize("Hello, World! a 你好 x1")).toEqual(["hello", "world", "你好", "x1"]);
    expect(tokenize("")).toEqual([]);
  });
  it("shannonEntropy is normalised by log2(max(K,2))", () => {
    expect(shannonEntropy(["A", "A", "B", "B"], 2)).toBeCloseTo(1, 12);
    expect(shannonEntropy(["A", "A", "A"], 4)).toBe(0);
    expect(shannonEntropy(["A", "B", "C"], 3)).toBeCloseTo(1, 12);
    expect(shannonEntropy(["A", "B", "C"], 4)).toBeCloseTo(Math.log2(3) / 2, 12); // 0.7924812503605781
    expect(shannonEntropy(["A", "A", "B"], 2)).toBeCloseTo(0.9182958340544896, 12);
    expect(shannonEntropy([], 3)).toBe(0);
    expect(shannonEntropy(["A", "B"], 1)).toBeCloseTo(1, 12); // K clamped to 2
  });
  it("cosineDistance", () => {
    expect(cosineDistance(v({ a: 1 }), v({ a: 3 }))).toBeCloseTo(0, 12);
    expect(cosineDistance(v({ a: 1 }), v({ b: 1 }))).toBe(1);
    expect(cosineDistance(v({}), v({ b: 1 }))).toBe(1);
    expect(cosineDistance(v({ a: 1, b: 1 }), v({ a: 1 }))).toBeCloseTo(1 - 1 / Math.SQRT2, 12);
  });
  it("tf-idf: term present in every document has idf ln((N+1)/(N+1)) = 0", () => {
    const [d1, d2] = buildTfIdfVectors(["apple banana", "apple cherry"]);
    expect(d1.get("apple")).toBe(0);
    expect(d1.get("banana")).toBeCloseTo(0.5 * Math.log(3 / 2), 12);
    expect(d2.get("cherry")).toBeCloseTo(0.5 * Math.log(3 / 2), 12);
    expect(cosineDistance(d1, d2)).toBe(1);
  });
  it("kCenterGreedy picks the farthest point; seed picks the start (|seed| mod n)", () => {
    const items = [{ id: "A", vec: v({ x: 1 }) }, { id: "B", vec: v({ y: 1 }) }, { id: "C", vec: v({ x: 0.9, y: 0.1 }) }];
    expect(kCenterGreedy(items, 2, 0)).toEqual(["A", "B"]);
    expect(kCenterGreedy(items, 2, 1)).toEqual(["B", "A"]);
    expect(kCenterGreedy(items, 2, 4)).toEqual(["B", "A"]); // 4 mod 3 = 1
    expect(kCenterGreedy(items, 2, -4)).toEqual(["B", "A"]);
    expect(kCenterGreedy(items, 3, 0)).toEqual(["A", "B", "C"]);
    expect(kCenterGreedy(items, 5, 0)).toEqual(["A", "B", "C"]); // m >= n returns everything in input order
    expect(kCenterGreedy(items, 0, 0)).toEqual([]);
    expect(kCenterGreedy([], 3, 0)).toEqual([]);
  });
  it("kCenterGreedy ties resolve to the lowest index", () => {
    const items = [{ id: "S", vec: v({ a: 1 }) }, { id: "P", vec: v({ b: 1 }) }, { id: "Q", vec: v({ c: 1 }) }];
    expect(kCenterGreedy(items, 2, 0)).toEqual(["S", "P"]); // P and Q are both at distance 1
  });
});

describe("seeded randomness (pinned to an independent Python implementation of mulberry32)", () => {
  it("mulberry32 reference values", () => {
    const r = mulberry32(12345);
    expect([r(), r(), r()]).toEqual([0.9797282677609473, 0.3067522644996643, 0.484205421525985]);
    const z = mulberry32(0);
    expect([z(), z()]).toEqual([0.26642920868471265, 0.0003297457005828619]);
  });
  it("shuffle is a deterministic permutation", () => {
    const base = Array.from({ length: 20 }, (_, i) => i);
    const s1 = seededShuffle(base, 7);
    expect(seededShuffle(base, 7)).toEqual(s1);
    expect([...s1].sort((a, b) => a - b)).toEqual(base);
    expect(seededShuffle(base, 8)).not.toEqual(s1);
    expect(base).toEqual(Array.from({ length: 20 }, (_, i) => i)); // input untouched
    expect(seededShuffle([], 1)).toEqual([]);
  });
});

describe("selectEdAl", () => {
  const mkS = (id: string, entropy: number, text: string): Scored => ({ item_id: id, text, sampled: [], failed_samples: 0, entropy });
  it("ranks by entropy (stable on ties), keeps top-H, then k-center picks M diverse units", () => {
    const scored = [mkS("u1", 0.2, "apple pie"), mkS("u2", 0.9, "apple tart"), mkS("u3", 0.9, "stock market crash"), mkS("u4", 0.5, "apple crumble"), mkS("u5", 0.1, "zebra")];
    const out = selectEdAl(scored, { topH: 3, activeM: 2, seed: 0 });
    expect(out.map((o) => o.item_id)).toEqual(["u2", "u3", "u4", "u1", "u5"]); // u2 before u3: input order breaks the tie
    expect(out.map((o) => o.entropy_rank)).toEqual([1, 2, 3, 4, 5]);
    expect(out.filter((o) => o.in_top_h).map((o) => o.item_id)).toEqual(["u2", "u3", "u4"]);
    // seed 0 starts at the top item u2; farthest of {u3,u4} in tf-idf space is the topically different u3
    expect(out.filter((o) => o.selected).map((o) => [o.item_id, o.selection_rank])).toEqual([["u2", 1], ["u3", 2]]);
    expect(out.find((o) => o.item_id === "u5")!.selection_rank).toBeNull();
  });
  it("empty input and M larger than the pool", () => {
    expect(selectEdAl([], { topH: 5, activeM: 3, seed: 1 })).toEqual([]);
    const out = selectEdAl([mkS("a", 0.3, "one"), mkS("b", 0.4, "two")], { topH: 5, activeM: 10, seed: 3 });
    expect(out.every((o) => o.selected && o.in_top_h)).toBe(true);
  });
  it("is deterministic", () => {
    const scored = Array.from({ length: 30 }, (_, i) => mkS(`u${i}`, (i * 7 % 10) / 10, `text number ${i} about topic ${i % 4}`));
    expect(selectEdAl(scored, { topH: 12, activeM: 5, seed: 99 })).toEqual(selectEdAl(scored, { topH: 12, activeM: 5, seed: 99 }));
  });
});

describe("parseEdAlParams", () => {
  const rnd = () => 4242;
  it("defaults (the V1 defaults) and random seed injection", () => {
    expect(parseEdAlParams({}, rnd)).toEqual({ ok: true, params: { candidateK: 80, topH: 40, sampleN: 3, activeM: 20, temperature: 0.7, seed: 4242 } });
  });
  it("accepts valid values", () => {
    expect(parseEdAlParams({ candidate_k: 50, top_h: 20, sample_n: 5, active_m: 10, temperature: 1.2, seed: 7 }, rnd)).toEqual({ ok: true, params: { candidateK: 50, topH: 20, sampleN: 5, activeM: 10, temperature: 1.2, seed: 7 } });
  });
  it("rejects (never clamps) invalid values with a field-specific message", () => {
    for (const [body, field] of [
      [{ candidate_k: 5 }, "candidate_k"], [{ candidate_k: 501 }, "candidate_k"], [{ sample_n: 0 }, "sample_n"], [{ sample_n: 2.5 }, "sample_n"],
      [{ temperature: 3 }, "temperature"], [{ temperature: "hot" }, "temperature"], [{ seed: -1 }, "seed"], [{ active_m: 50, top_h: 20 }, "active_m"], [{ top_h: 100, candidate_k: 50 }, "top_h"]
    ] as const) {
      const r = parseEdAlParams(body, rnd);
      expect(r.ok, JSON.stringify(body)).toBe(false);
      expect((r as any).field).toBe(field);
    }
  });
});
