# User guide (reviewers and project owners)

You need nothing but a browser. The steps below use the public example files; no private data is involved.

1. **Sign in** (`/login`): your e-mail address, a password and a display name. The **first** sign-in with an e-mail sets that account's password (at least 10 characters); every later sign-in needs the same password. On a local test install any e-mail works (e.g. `owner@example.org`). Your e-mail is never shown in exports (participants are pseudonymised as `P_<12 hex>`).
2. **New project** (`Projects → New`): name → data type (sentence / dialogue / generic / document) → **upload a file** (drag-and-drop, choose a file, or *Use example*).
   Read the message under the upload box: a green check means the file was parsed and validated; red lists exactly what to fix.
   → chunking mode (see [INPUT_FORMATS.md](INPUT_FORMATS.md)) → coding scheme (add at least two labels, e.g. `POSITIVE`, `NEGATIVE`, `NEUTRAL`; `apps/web/public/examples/codebook_example.json` lists examples) → labeling mode → invite → **Create**.
3. **Phase 1 – your own labels (H1).** Open the project → *Label*. Click a label (or press 1–9). The AI is not shown anywhere in this phase.
4. **Phase 2 – AI-assisted review (H2).** The owner opens Phase 2 under *AI-assisted review → Manage* (switch the LLM provider to *mock* for a no-key demo; the page is then badged **DEMO**).
   Participants open *AI-assisted review*, press *Get suggestion* (or *Get all*), then **Accept**, **Change** (choose another label, optionally explain) or **Accept All**. Accept All stays disabled ("Waiting for AI suggestions…") while any suggestion is still loading; a readiness line shows how many suggestions are ready, missing or failed. The confirmation dialog lists exactly the units that will be accepted and warns when some units have no suggestion (for example because a request failed); those units stay open, can be retried with *Get suggestion*, and are reported as remaining after the bulk acceptance.
   A decision is final once recorded; retrying after a dropped connection never records it twice.
5. **Dashboard and export** (*Manage*): counts of accept / change / Accept All, the five transition categories, H1-independence status and Cohen's κ (shown as "undefined" when it cannot be computed). Download the provenance tables as CSV/JSONL/JSON.
6. **Re-annotation (ED-AL).** The owner runs *Entropy-diversity active selection* in *Manage*, publishes the selected units, and participants label them under *Re-annotation round*. These labels are stored separately from H1/A/H2.

## The three input modes in one line each
* **Sentence** – each row is one sentence; each is a unit.
* **Dialogue** – each row is one turn; speaker is shown with the unit.
* **Generic** – each record's text field is a unit; extra fields are kept as metadata.
* **Document (essay)** – complete essays are imported (chunking mode *Essay / document → sentences* or *→ paragraphs*); each sentence or paragraph is a unit, and while coding it the whole essay is shown with the unit highlighted (Phase 1 always, Phase 2 behind *Show document*).

## Language
Switch between English, 简体中文 and 繁體中文 from the language switcher; the choice is remembered in the browser.

## Not available in this build
The original V1 workshop tool (`/welcome`, `/user/*`, `/admin/*`) needs a separate hosted backend that is not part of this repository.
It is hidden unless a deployment sets `VITE_ENABLE_V1_WORKSHOP=true`.
