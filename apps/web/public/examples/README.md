# MNotation example files

All content is synthetic (written for this repository) and contains no participant data.
Every file here is exercised by the automated importer tests (`workers/api/src/__tests__/importer.test.ts`).

| File | Mode | Notes |
|---|---|---|
| `sentence_example.csv` / `.jsonl` | Sentence | one independent sentence per record; `id` + `text` |
| `dialogue_example.csv` | Dialogue | one utterance per row; `turn`, `speaker`, `text`; use chunk mode `dialogue_turns` |
| `generic_example.json` / `.txt` | Generic | any records with a text field / one text per line |
| `essay_full_context_example.txt` | Document | long text; use chunk mode `sentences` or `paragraphs` to create codable units |
| `codebook_example.json` | Codebook | the code list used in the examples |
| `invalid/*` | — | files that must be rejected, each with a specific, actionable message |

See `docs/INPUT_FORMATS.md` for the full specification.
