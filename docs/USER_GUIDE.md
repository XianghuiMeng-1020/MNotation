# User guide (reviewers and project owners)

You need nothing but a browser. The steps below use the public example files; no private data is involved.

1. **Sign in** (`/login`): your e-mail address and a password (a display name is optional). An account that already has a password needs that password. An invited account, or an account that has never set a password, also needs the activation code you were given; it is entered in the activation-code field and works once. The local development server started with `node scripts/e2e-api.mjs` is a reviewer demonstration: a brand-new e-mail can choose a password there, and that account cannot call a paid model. Your e-mail is never shown in exports (participants are pseudonymised as `P_<12 hex>`). The top bar shows who is signed in and has a **Sign out** button.
2. **New project** (`Projects → New`): name → data type (sentence / dialogue / generic / document) → **upload a file** (drag-and-drop, choose a file, or *Use example*).
   Read the message under the upload box: a ✓ means the file was parsed and validated ("records" are the rows or essays in the file; they are split into coding units at the next step); ✗ lists exactly what to fix.
   → chunking mode (see [INPUT_FORMATS.md](INPUT_FORMATS.md)) → coding scheme (at least two codes are required: add them, press *Use the example codebook*, or *Import codebook (JSON)*) → *How coding works* (a summary of Phase 1 → Phase 2 → export) → invite (people are added as coders; no e-mail is sent, so give each person the site address and the activation code the page shows once) → **Create**.
3. **Phase 1 – your own labels (H1).** Open the project → *Label*. Click a label (or press 1–9). The AI is not shown anywhere in this phase.
4. **Phase 2 – AI-assisted review (H2).** The owner opens *Phase 2 controls & dashboard* (a button on the project page, also linked from *AI-assisted review (Phase 2)*), chooses the provider *Demonstration (no network, no key)* for a no-key demo (the review page is then badged **DEMO**), and presses *Open Phase 2* and then *Yes, open Phase 2* (this cannot be undone: Phase-1 labels are frozen from then on, even if Phase 2 is closed again later).
   Participants open *AI-assisted review*, press *Get AI suggestion* (or *Get suggestions for all pending units*), then **Accept**, **Change** (choose another label, optionally explain) or **Accept All**. Accept All stays disabled ("Waiting for AI suggestions…") while any suggestion is still loading; a readiness line shows how many suggestions are ready, missing or failed. The confirmation dialog lists exactly the units that will be accepted and warns when some units have no suggestion (for example because a request failed); those units stay open, can be retried with *Get suggestion*, and are reported as remaining after the bulk acceptance.
   A decision is final once recorded; retrying after a dropped connection never records it twice.
5. **Dashboard and export** (*Phase 2 controls & dashboard*): counts of accept / change / Accept All, the five transition categories, H1-independence status and Cohen's κ (shown as "undefined" when it cannot be computed). Download the provenance tables as CSV/JSONL/JSON; the columns are defined in [DATA_DICTIONARY.md](DATA_DICTIONARY.md) (also shown under *Show the column definitions* next to the export buttons), and `source_id` is the record id from your uploaded file.
6. **Re-annotation (ED-AL).** The owner runs *Entropy-diversity active selection* in *Phase 2 controls & dashboard*, publishes the selected units, and participants label them under *Re-annotation round*. These labels are stored separately from H1/A/H2.

## The three input modes in one line each
* **Sentence** – each row is one sentence; each is a unit.
* **Dialogue** – each row is one turn (chunking mode *Dialogue Turns*, chosen automatically for this data type); a `speaker` or `role` column is shown with the unit.
* **Generic** – each record's text field is a unit; extra fields are kept as metadata.
* **Document (essay)** – complete essays are imported (chunking mode *Essay / document → sentences* or *→ paragraphs*); each sentence or paragraph is a unit, and while coding it the whole essay is shown with the unit highlighted (Phase 1 always, Phase 2 behind *Show document*).

## Language
Switch between English, 简体中文 and 繁體中文 from the language switcher; the choice is remembered in the browser.

## Not available in this build
The original V1 workshop tool (`/welcome`, `/user/*`, `/admin/*`) needs a separate hosted backend that is not part of this repository.
It is hidden unless a deployment sets `VITE_ENABLE_V1_WORKSHOP=true`.
