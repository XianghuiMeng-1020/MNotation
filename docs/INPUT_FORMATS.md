# Input formats and the three coding modes

MNotation codes **units**. What a unit is depends on the input mode you choose when you create a project.
Every example below is a real file in `apps/web/public/examples/` (also downloadable from the upload step of the project wizard,
where "Use example" loads it directly). All example content is synthetic.

| Mode (wizard "data type") | Unit | Typical file | Chunking mode to choose |
|---|---|---|---|
| **Sentence** | one independent sentence per record | `sentence_example.csv`, `sentence_example.jsonl` | `Row per Item` |
| **Dialogue** | one utterance (turn) per record; the speaker is kept with the unit | `dialogue_example.csv` | `Dialogue Turns` |
| **Generic** | any record that has a text field (survey answer, comment, note) | `generic_example.json`, `generic_example.txt` | `Row per Item` |
| **Document** (essay) | a long text split into codable units (sentences or paragraphs) | `essay_full_context_example.txt` | `Sentences` or `Paragraphs` |

## Accepted files

`csv`, `tsv`, `json` (array of objects), `jsonl`, `txt`, `md`, `xlsx`, `docx`, `pdf`. UTF-8 with or without BOM (Chinese text is supported).
Limits: 10 MB per file, 50 000 records, 20 000 characters per record.

The text column is detected from `text, content, sentence, utterance, message, essay, body, document, transcript`; you can choose another column in step 4.
An `id` column is optional; if present it must be unique.

## Exact working examples

**Sentence (CSV)** — header `id,text`:

```csv
id,text
s01,"Remote learning gave me more time to review lecture recordings."
s02,"I felt isolated because I rarely talked to classmates."
```

**Dialogue (CSV)** — header `turn,speaker,text`; choose chunking mode *Dialogue Turns* and the `speaker` column:

```csv
turn,speaker,text
1,Tutor,"What part of the problem did you try first?"
2,Student,"I started by drawing the triangle, but I got stuck on the angle."
```

**Generic (JSON)** — an array of objects with a text field; extra fields are kept as metadata:

```json
[{"id": "r01", "text": "I waited forty minutes and nobody told me why.", "source": "survey"}]
```

**Generic (TXT)** — one text per line.

**Document / essay (TXT)** — a long text with blank lines between paragraphs. Choose *Sentences* (one unit per sentence) or *Paragraphs*.
Each unit is shown on its own: the surrounding text is **not** displayed next to the unit in the current version (a known limitation, see `docs/KNOWN_LIMITATIONS.md`). If coders need the surrounding context, keep the context in the unit itself (e.g. use paragraphs) or use `Row per Item` with a context column.

## What happens to bad files

Nothing is imported silently. The upload step lists every problem with a code, a message, the line/record number and a hint, and the
**Next** button stays disabled until the file is valid. Files that must be rejected are in `apps/web/public/examples/invalid/`
(`empty.csv`, `no_text.csv`, `unclosed_quote.csv`, `duplicate_id.csv`, `too_many_fields.csv`, `bad_line.jsonl`, `not_an_array.json`).
Spreadsheet formulas in text cells are neutralised in CSV exports (a leading `'`), never executed.

The validation logic is `workers/api/src/importer.ts` and is the same code the browser runs before upload, so the message you see is the message the server would give.
