# Input formats and the three coding modes

MNotation codes **units**. What a unit is depends on the input mode you choose when you create a project.
Every example below is a real file in `apps/web/public/examples/` (also downloadable from the upload step of the project wizard,
where "Use example" loads it directly). All example content is synthetic.

| Mode (wizard "data type") | Unit | Typical file | Chunking mode to choose |
|---|---|---|---|
| **Sentence** | one independent sentence per record | `sentence_example.csv`, `sentence_example.jsonl` | `Row per Item` |
| **Dialogue** | one utterance (turn) per record; the speaker is kept with the unit | `dialogue_example.csv` | `Dialogue Turns` |
| **Generic** | any record that has a text field (survey answer, comment, note) | `generic_example.json`, `generic_example.txt` | `Row per Item` |
| **Document** (essay) | one sentence or paragraph of a complete essay, coded with the whole essay shown around it | `essays_example.txt`, `essays_example.csv` | `Essay / document → sentences` or `Essay / document → paragraphs` |

## Accepted files

`csv`, `tsv`, `json` (array of objects), `jsonl`, `txt`, `md`, `xlsx`, `docx`, `pdf`. UTF-8 with or without BOM (Chinese text is supported).
Limits: 10 MB per file, 50 000 records, 20 000 characters per record (200 000 characters per document in the essay / document modes).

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

### Document / essay mode (full-essay context)

Pick the data type **Document** in the wizard and the chunking mode **Essay / document → sentences** (one unit per sentence)
or **Essay / document → paragraphs** (one unit per paragraph). Each input document is kept as a whole; its units are what
participants code.

**TXT / MD** — one or more essays. Separate essays with a line containing only `---`. An essay may start with a title line
`# Title`. Blank lines separate paragraphs.

```text
# Essay A: Online learning
Online learning gave me more flexibility. I could watch lectures at night.

However, I missed talking to classmates.
---
# Essay B: Group projects
Group projects taught me to plan. ...
```

The essays get the ids `doc_1`, `doc_2`, … in file order.

**CSV / TSV / JSON / JSONL / XLSX** — one essay per record. The essay id is taken from the first of `doc_id`, `document_id`,
`essay_id`, `id` that exists (otherwise `doc_N`); an optional `title` column is shown as the essay title; paragraphs inside the text
cell are separated by a blank line.

```csv
doc_id,title,text
essay_A,Online learning,"Online learning gave me more flexibility. I could watch lectures at night.

However, I missed talking to classmates."
```

**DOCX / PDF** — the whole file is one essay (`doc_1`), paragraphs as in the file.

What this gives you:

* Every unit stores its essay id and its position in the essay (1, 2, 3 …), plus the paragraph number.
* **Phase 1** shows the complete essay above the coding form with the unit being coded highlighted, scrolled into view and
  labelled "unit *i* of *n* in this document". The essay is context only; nothing about the AI is shown.
* **Phase 2** shows, next to every AI suggestion, a "Show document" toggle that opens the same essay with the unit highlighted.
* What the AI model receives is set by the administrator (Phase 2 settings, "Context sent to the model"): by default the essay
  with the unit marked as `[[TARGET]] … [[/TARGET]]` (whole units around the unit, at most 8 000 characters, cuts shown as `[…]`),
  or only the unit text. The scope used is stored on every AI suggestion (`context_scope`) and is part of the prompt hash.
* Exports carry `doc_id` and `unit_index_in_doc`, so every essay can be rebuilt by grouping on `doc_id` and sorting on
  `unit_index_in_doc` (see `docs/DATA_DICTIONARY.md`).

The older chunking modes *Sentences* and *Paragraphs* still exist for compatibility: they cut a text into isolated units
without document context.

## What happens to bad files

Nothing is imported silently. The upload step lists every problem with a code, a message, the line/record number and a hint, and the
**Next** button stays disabled until the file is valid. Files that must be rejected are in `apps/web/public/examples/invalid/`
(`empty.csv`, `no_text.csv`, `unclosed_quote.csv`, `duplicate_id.csv`, `too_many_fields.csv`, `bad_line.jsonl`, `not_an_array.json`).
Spreadsheet formulas in text cells are neutralised in CSV exports (a leading `'`), never executed.

The validation logic is `workers/api/src/importer.ts` and is the same code the browser runs before upload, so the message you see is the message the server would give.
