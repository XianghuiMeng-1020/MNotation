#!/usr/bin/env python3
"""
Independent re-computation of the MNotation provenance statistics. Standard library only; shares NO code with the worker.

  python3 scripts/reconstruct_provenance.py --selftest
      Runs fixed fixtures whose expected values were worked out by hand (documented next to each fixture).

  python3 scripts/reconstruct_provenance.py --export units.jsonl [--summary-out out.json]
      Recomputes the transition category of every row of a provenance export (table=units, format=jsonl) from
      h1_label / ai_label / h2_label and compares it with the exported category; also prints the category counts,
      interaction counts and Cohen's kappa (H1 vs A, H2 vs A). Exit 1 on any mismatch.
      For essay/document projects it also checks that doc_id + unit_index_in_doc place every unit at exactly one position
      and, with --documents-out FILE, writes the essays rebuilt in order (unit text only if exported with include_text=1).

  python3 scripts/reconstruct_provenance.py --db state.sqlite --project <project_id>
      Rebuilds the same table directly from the raw tables (manual_labels, ai_proposals, h2_decisions) and checks that the
      decision snapshots (h1_label / proposed_label) equal the live rows. Use a COPY of the database (read-only open is enforced).

Kappa is reported as null where it is mathematically undefined (no pairs, or chance agreement = 1).
"""
import argparse, json, sqlite3, sys
from collections import Counter

CATS = ["initial_agreement_retained", "alignment_after_disagreement", "initial_human_label_retained",
        "alternative_label_selected", "departure_after_agreement"]

def present(x):
    return isinstance(x, str) and x.strip() != ""

def categorize(h1, a, h2):
    """Truth-table form (independent of the worker's if/else cascade)."""
    if not present(h1) or not present(a) or not present(h2):
        return None
    return TABLE[(h1 == a, h2 == a, h2 == h1)]

# (H1==A, H2==A, H2==H1) -> category. Combinations that cannot occur (e.g. H1==A and H2==A but H2!=H1) are absent.
TABLE = {
    (True, True, True): CATS[0],     # H1=A, H2=A
    (True, False, False): CATS[4],   # H1=A, H2 differs
    (False, True, False): CATS[1],   # H1!=A, H2=A
    (False, False, True): CATS[2],   # H1!=A, H2=H1
    (False, False, False): CATS[3],  # H1!=A, H2 is a third label
}

def kappa(pairs):
    """Cohen's kappa from the contingency table (not from marginal vectors)."""
    n = len(pairs)
    if n == 0:
        return None
    cats = sorted({c for p in pairs for c in p})
    table = {(r, c): 0 for r in cats for c in cats}
    for r, c in pairs:
        table[(r, c)] += 1
    po = sum(table[(c, c)] for c in cats) / n
    pe = sum((sum(table[(c, k)] for k in cats) / n) * (sum(table[(k, c)] for k in cats) / n) for c in cats)
    if abs(1 - pe) < 1e-12:
        return None
    return (po - pe) / (1 - pe)

def summarize(rows):
    complete = [r for r in rows if present(r.get("h1_label")) and present(r.get("ai_label")) and present(r.get("h2_label"))]
    cnt = Counter(categorize(r["h1_label"], r["ai_label"], r["h2_label"]) for r in complete)
    return {
        "rows": len(rows), "complete": len(complete),
        "transition_counts": {c: cnt.get(c, 0) for c in CATS},
        "interaction_counts": dict(Counter(r.get("interaction_type") for r in complete)),
        "kappa_h1_vs_ai": kappa([(r["h1_label"], r["ai_label"]) for r in complete]),
        "kappa_h2_vs_ai": kappa([(r["h2_label"], r["ai_label"]) for r in complete]),
    }

# ---------------------------------------------------------------- fixtures (expected values derived by hand)
TRANSITION_FIXTURES = [  # (H1, A, H2) -> expected category
    ("X", "X", "X", CATS[0]), ("X", "Y", "Y", CATS[1]), ("X", "Y", "X", CATS[2]),
    ("X", "Y", "Z", CATS[3]), ("X", "X", "Y", CATS[4]),
    ("x", "X", "X", CATS[1]),          # case-sensitive: x != X
    ("X", "X", "", None), ("", "X", "X", None), ("X", None, "X", None), ("X", "X", "  ", None),
]
KAPPA_FIXTURES = [
    # name, pairs, expected
    ("textbook 2x2: 20 yy, 5 yn, 10 ny, 15 nn -> po=.7, pe=.5", [("y", "y")] * 20 + [("y", "n")] * 5 + [("n", "y")] * 10 + [("n", "n")] * 15, 0.4),
    ("perfect agreement, 2 categories -> po=1, pe=.5", [("a", "a"), ("b", "b")], 1.0),
    ("complete disagreement -> po=0, pe=.5", [("a", "b"), ("b", "a")], -1.0),
    ("3 categories: po=4/6, pe=1/3", [("a", "a"), ("a", "a"), ("b", "b"), ("b", "c"), ("c", "c"), ("c", "b")], 0.5),
    ("single category, all agree -> pe=1, undefined", [("a", "a")] * 4, None),
    ("no pairs -> undefined", [], None),
    ("constant raters that disagree (a vs b) -> pe=0, po=0", [("a", "b")] * 3, 0.0),
]

def _u(item, doc, idx):
    return {"item_id": item, "doc_id": doc, "unit_index_in_doc": idx}
DOCUMENT_FIXTURES = [
    # name, rows, expected number of problems, expected rebuilt order (None = not checked)
    ("two essays, rows out of order, two participants", [_u("b2", "B", 2), _u("a1", "A", 1), _u("b1", "B", 1), _u("a2", "A", "2"), _u("a1", "A", 1)], 0, {"A": ["a1", "a2"], "B": ["b1", "b2"]}),
    ("non-document rows are ignored", [{"item_id": "s1", "doc_id": "", "unit_index_in_doc": ""}], 0, {}),
    ("two units at the same position", [_u("a1", "A", 1), _u("a9", "A", 1)], 1, None),
    ("one unit at two positions", [_u("a1", "A", 1), _u("a1", "A", 2)], 1, None),
    ("doc_id without position", [_u("a1", "A", "")], 1, None),
]

def selftest():
    fails = []
    for h1, a, h2, exp in TRANSITION_FIXTURES:
        got = categorize(h1, a, h2)
        if got != exp:
            fails.append(f"transition ({h1!r},{a!r},{h2!r}): expected {exp}, got {got}")
    for name, pairs, exp in KAPPA_FIXTURES:
        got = kappa(pairs)
        ok = (got is None and exp is None) or (got is not None and exp is not None and abs(got - exp) < 1e-9)
        if not ok:
            fails.append(f"kappa [{name}]: expected {exp}, got {got}")
    for name, rows, n_bad, rebuilt in DOCUMENT_FIXTURES:
        got_bad = len(check_documents(rows))
        got_docs = {d: [u["item_id"] for u in us] for d, us in documents(rows).items()}
        if got_bad != n_bad or (rebuilt is not None and got_docs != rebuilt):
            fails.append(f"documents [{name}]: expected {n_bad} problems / {rebuilt}, got {got_bad} / {got_docs}")
    print(json.dumps({"transition_fixtures": len(TRANSITION_FIXTURES), "kappa_fixtures": len(KAPPA_FIXTURES), "document_fixtures": len(DOCUMENT_FIXTURES), "failures": fails}, indent=2))
    return 1 if fails else 0

def from_export(path):
    text = open(path, encoding="utf-8-sig").read().strip()
    rows = json.loads(text) if text.startswith("[") else [json.loads(l) for l in text.splitlines() if l.strip()]
    bad = []
    for r in rows:
        if not (present(r.get("h1_label")) and present(r.get("ai_label")) and present(r.get("h2_label"))):
            if r.get("transition_category") not in (None, ""):
                bad.append(f"incomplete row classified: {r.get('item_id')} -> {r.get('transition_category')}")
            continue
        exp = categorize(r["h1_label"], r["ai_label"], r["h2_label"])
        if r.get("transition_category") != exp:
            bad.append(f"{r.get('item_id')}: exported {r.get('transition_category')!r}, recomputed {exp!r}")
    bad += check_documents(rows)
    return rows, bad

def check_documents(rows):
    """Essay/document exports: every unit must map to exactly one (doc_id, position) and no position may hold two units."""
    bad, pos_of, unit_at = [], {}, {}
    for r in rows:
        doc = r.get("doc_id")
        if not present(doc):
            continue
        try:
            idx = int(r.get("unit_index_in_doc"))
        except (TypeError, ValueError):
            bad.append(f"{r.get('item_id')}: doc_id {doc!r} without a valid unit_index_in_doc")
            continue
        key = (doc, idx)
        if pos_of.setdefault(r.get("item_id"), key) != key:
            bad.append(f"{r.get('item_id')}: placed at {pos_of[r.get('item_id')]} and at {key}")
        if unit_at.setdefault(key, r.get("item_id")) != r.get("item_id"):
            bad.append(f"{doc} position {idx}: units {unit_at[key]} and {r.get('item_id')}")
    return bad

def documents(rows):
    """doc_id -> ordered unit ids (and text when the export included it), rebuilt only from doc_id + unit_index_in_doc."""
    docs = {}
    for r in rows:
        if present(r.get("doc_id")) and str(r.get("unit_index_in_doc", "")).strip().isdigit():
            docs.setdefault(r["doc_id"], {})[int(r["unit_index_in_doc"])] = (r.get("item_id"), r.get("unit_text") or "")
    return {d: [{"unit_index": i, "item_id": u[0], "text": u[1]} for i, u in sorted(m.items())] for d, m in sorted(docs.items())}

def from_db(path, project):
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    rows, bad = [], []
    q = """SELECT d.user_id, d.item_id, d.interaction_type, d.h1_label AS snap_h1, d.proposed_label AS snap_a, d.final_label AS h2,
                  d.proposal_id, p.proposed_label AS live_a, p.status AS pstatus, m.label AS live_h1
           FROM h2_decisions d
           LEFT JOIN ai_proposals p ON p.proposal_id = d.proposal_id
           LEFT JOIN manual_labels m ON m.project_id=d.project_id AND m.user_id=d.user_id AND m.item_id=d.item_id AND m.phase='normal'
           WHERE d.project_id = ?"""
    for r in con.execute(q, (project,)):
        if r["live_h1"] != r["snap_h1"]:
            bad.append(f"{r['item_id']}: H1 snapshot {r['snap_h1']!r} != live manual_labels {r['live_h1']!r}")
        if r["live_a"] != r["snap_a"] or r["pstatus"] != "valid":
            bad.append(f"{r['item_id']}: AI snapshot {r['snap_a']!r} != proposal row {r['live_a']!r} (status {r['pstatus']})")
        rows.append({"item_id": r["item_id"], "h1_label": r["live_h1"], "ai_label": r["live_a"], "h2_label": r["h2"], "interaction_type": r["interaction_type"]})
    return rows, bad

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--export")
    ap.add_argument("--db")
    ap.add_argument("--project")
    ap.add_argument("--summary-out")
    ap.add_argument("--documents-out", help="with --export: write the essays rebuilt from doc_id + unit_index_in_doc as JSON")
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    if a.export:
        rows, bad = from_export(a.export)
    elif a.db and a.project:
        rows, bad = from_db(a.db, a.project)
    else:
        ap.error("give --selftest, --export FILE, or --db FILE --project ID")
    out = {"summary": summarize(rows), "mismatches": bad}
    docs = documents(rows)
    if docs:
        out["documents"] = {d: len(u) for d, u in docs.items()}
    if a.documents_out:
        json.dump(docs, open(a.documents_out, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    if a.summary_out:
        json.dump(out, open(a.summary_out, "w"), indent=2)
    print(json.dumps(out, indent=2))
    return 1 if bad else 0

if __name__ == "__main__":
    sys.exit(main())
