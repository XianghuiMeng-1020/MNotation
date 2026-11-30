import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { __allMessages } from "./i18n";
import { phase2LocalePack } from "./locales/phase2";
import { importLocalePack } from "./locales/import";

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const src = walk(join(__dirname, "..")).filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"));

describe("i18n completeness", () => {
  it("the Phase 2 and import packs have identical keys in en / zh-Hans / zh-Hant", () => {
    for (const pack of [phase2LocalePack, importLocalePack]) {
      const en = Object.keys(pack.en).sort();
      expect(Object.keys(pack["zh-Hans"]).sort()).toEqual(en);
      expect(Object.keys(pack["zh-Hant"]).sort()).toEqual(en);
    }
  });

  it("no translation is empty and placeholders match across languages", () => {
    const ph = (s: string) => (s.match(/\{[a-zA-Z]+\}/g) ?? []).sort().join(",");
    for (const [k, en] of Object.entries(phase2LocalePack.en)) {
      for (const loc of ["zh-Hans", "zh-Hant"] as const) {
        const v = phase2LocalePack[loc][k];
        expect(v && v.trim().length > 0, `${loc}:${k} empty`).toBe(true);
        expect(ph(v), `${loc}:${k} placeholders`).toBe(ph(en));
      }
    }
  });

  it("every literal t('key') used by the Phase 2 / import / re-annotation UI exists in all three languages", () => {
    const files = src.filter((f) => /Phase2|Reannotate|DataUploader|ImportIssues|ImportGuide|phase2Errors|App\.tsx/.test(f));
    const missing: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/\bt\(\s*["']([a-z0-9]+\.[A-Za-z0-9_.]+)["']/g)) {
        for (const loc of ["en", "zh-Hans", "zh-Hant"] as const) if (!(m[1] in __allMessages[loc])) missing.push(`${loc}:${m[1]} (${f})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("dynamic key families (cond / decided / transitions / independence / error codes / kinds) are fully defined", () => {
    const need = [
      ...["prompt1", "prompt2", "custom"].map((c) => `p2.cond.${c}`),
      ...["accept", "override", "bulk_accept"].map((c) => `p2.decided.${c}`),
      ...["initial_agreement_retained", "alignment_after_disagreement", "initial_human_label_retained", "alternative_label_selected", "departure_after_agreement"].map((c) => `adm2.dash.t.${c}`),
      ...["before_first_ai_exposure", "no_ai_exposure_recorded", "after_first_ai_exposure", "unverified_legacy"].map((c) => `adm2.dash.i.${c}`),
      ...["h1_required", "phase2_closed", "already_decided", "idempotency_conflict", "batch_rejected", "count_mismatch", "invalid_model_output", "llm_rate_limited", "llm_timeout", "llm_auth_error", "llm_upstream_error", "no_llm_provider", "explanation_required", "invalid_label", "custom_limit_exceeded"].map((c) => `p2.err.${c}`),
      ...["already_reannotated", "finish_review_first", "stale_run"].map((c) => `re.err.${c}`),
      ...["units", "proposals", "reannotations", "legacy"].map((c) => `adm2.export.${c}`),
      ...["candidate_k", "top_h", "sample_n", "active_m", "temperature", "seed"].map((c) => `adm2.edal.param.${c}`),
    ];
    const missing = need.flatMap((k) => (["en", "zh-Hans", "zh-Hant"] as const).filter((l) => !(k in __allMessages[l])).map((l) => `${l}:${k}`));
    expect(missing).toEqual([]);
  });
});
