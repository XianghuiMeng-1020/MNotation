# Full-context demonstration (essay and dialogue)

A reproducible run of the whole workflow on text where meaning depends on context. It shows what the software does; it is **not** a study. All labels are synthetic fixtures written by the developers, and the AI suggestions come from the built-in demonstration provider (marked `is_demo = 1`), not from a language model.

```bash
npm ci --ignore-scripts && npm rebuild esbuild workerd   # once
npm run demo:full-context                                # about 10 seconds, no account or API key
```

The script starts a private local copy of the app on a fresh database and, for each case:

1. creates a project with a documented codebook (`fixtures.json`);
2. imports an example file: the essay `apps/web/public/examples/essay_full_context_example.txt` with **Essay / document → sentences** (12 units, each coded with the whole essay shown and the unit highlighted), and the tutoring dialogue `dialogue_example.csv` with **Dialogue turns** (12 turns, English and Chinese);
3. lets two *fixture coders* submit their independent labels (H1);
4. opens Phase 2: the demonstration provider proposes a label per unit (A); for the essay the model input is the whole essay with the unit marked (`context_scope = document`);
5. records the fixture coders' final decisions (H2): accept, change label, or Accept All;
6. exports the records and checks them with the independent Python script (`scripts/reconstruct_provenance.py`, which does not use any application code): every coding history, transition category and κ is recomputed and compared, and the essay is rebuilt from `doc_id` + `unit_index_in_doc` and compared with the original text;
7. compares the in-app dashboard with the recomputation;
8. writes disagreement diagnostics.

## Output (`full-context-demo-output/<case>/`)

| File | Content |
|---|---|
| `units.jsonl`, `units.csv` | one row per coder and unit: H1, AI proposal, H2, interaction type, transition category (see `docs/DATA_DICTIONARY.md`) |
| `proposals.csv` | every AI proposal with prompt condition, context scope, provider (`mock-deterministic`) |
| `reconstruction_summary.json` | the Python recomputation; `mismatches` must be empty |
| `documents_rebuilt.json` | the essay rebuilt from the export, unit by unit |
| `disagreement_diagnostics.json` | agreement between the two fixture coders, human–AI agreement (κ, *not* inter-rater reliability), transition and interaction counts, and every unit on which the coders and the AI did not all agree |
| `../summary.json` | all checks and the diagnostics of both cases |

The diagnostics are identical on every run (the demonstration provider is deterministic and exports are pseudonymised per project, so the coders are named after the fixture they follow). The numbers describe the fixtures, not people or models: do not report them as findings.

CI runs this demonstration on every push and keeps the output as the `full-context-demo-output` artifact.
