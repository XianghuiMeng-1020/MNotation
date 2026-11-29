# MNotation example files

All content is synthetic (written for this repository) and contains no participant data.
Every file here is exercised by the automated importer tests (`workers/api/src/__tests__/importer.test.ts`).

| File | Mode | Notes |
|---|---|---|
| `sentence_example.csv` / `.jsonl` | Sentence | one independent sentence per record; `id` + `text` |
| `dialogue_example.csv` | Dialogue | one utterance per row; `turn`, `speaker`, `text`; use chunk mode `dialogue_turns` |
| `generic_example.json` / `.txt` | Generic | any records with a text field / one text per line |
| `essays_example.txt` | Document (essay) | three essays separated by a line `---`, each with an optional `# Title` line; use chunk mode `essay_sentences` (or `essay_paragraphs`): every unit keeps its essay id and position and is coded with the whole essay shown around it |
| `essays_example.csv` | Document (essay) | the same idea as a table: one essay per row, `doc_id`, `title`, `text` (paragraphs separated by a blank line inside the quoted cell) |
| `essay_full_context_example.txt` | Document (essay) | one longer essay; `essay_sentences` shows it in context. The older `sentences` / `paragraphs` modes cut it into isolated units without context |
| `codebook_example.json` | Codebook | the code list used in the examples |
| `invalid/*` | — | files that must be rejected, each with a specific, actionable message |

See `docs/INPUT_FORMATS.md` for the full specification.
