# Known limitations (current version)

* **Document mode shows each unit alone.** Sentences/paragraphs cut from an essay are displayed without their surrounding text. Whole-essay context display is not implemented.
* **V1 workshop tool is not part of this build.** Its pages need a separate hosted backend (not in this repository); they are hidden unless `VITE_ENABLE_V1_WORKSHOP=true`.
* **Mock provider ≠ model evidence.** Demo runs use a deterministic hash-based labeller; results must not be reported as model performance.
* **Real-model behaviour is only tested against a local stub.** Live Qwen/OpenAI/custom providers were not exercised in automated tests (no keys are used in CI).
* **Human–AI κ is agreement, not inter-rater reliability.**
* **Legacy projects** have `unverified_legacy` independence; no interaction types are inferred for historical records.
* **`active_ms`** measures card visibility in a visible tab; it is not an attention measure.
* **GDPR / ethics:** the software minimises data (pseudonymised exports, no e-mail by default) but makes no claim of GDPR compliance; compliance depends on the deployer's legal basis, consent process and hosting.
* **Absence of defects is not claimed.** The test suites show specific behaviours pass; they do not prove there are no other defects.
