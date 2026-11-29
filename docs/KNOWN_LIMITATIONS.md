# Known limitations (current version)

* **Full-essay context needs the essay / document chunking modes.** Only units imported with *Essay / document → sentences/paragraphs* are shown with their essay. Projects created with the older *Sentences*/*Paragraphs* modes, and all projects created before this version, have no document link and stay unit-only; the link is not reconstructed for existing data.
* **Model context is bounded.** In document scope the model receives at most 8 000 characters of the essay around the unit; for longer essays the remaining text is cut (shown to the model as `[…]`). Participants always see the whole essay.
* **Sign-in does not verify e-mail ownership.** The first sign-in with an address sets its password; no e-mail is sent. Until an account (including an invited one) has signed in once, whoever signs in first with that address owns it. There is no self-service password reset; the deployment operator clears a password with one database command (see TROUBLESHOOTING). Deployments that need verified identities should put the app behind Cloudflare Access.
* **V1 workshop tool is not part of this build.** Its pages need a separate hosted backend (not in this repository); they are hidden unless `VITE_ENABLE_V1_WORKSHOP=true`.
* **Mock provider ≠ model evidence.** Demo runs use a deterministic hash-based labeller; results must not be reported as model performance.
* **Real-model behaviour is only tested against a local stub.** Live Qwen/OpenAI/custom providers are not exercised in automated tests (no keys are used in CI). `scripts/live-provider-smoke.mjs` checks a real Qwen key through the whole application path when a key is supplied; it does not measure model quality.
* **Human–AI κ is agreement, not inter-rater reliability.**
* **Legacy projects** have `unverified_legacy` independence; no interaction types are inferred for historical records.
* **`active_ms`** measures card visibility in a visible tab; it is not an attention measure.
* **GDPR / ethics:** the software minimises data (pseudonymised exports, no e-mail by default) but makes no claim of GDPR compliance; compliance depends on the deployer's legal basis, consent process and hosting.
* **Absence of defects is not claimed.** The test suites show specific behaviours pass; they do not prove there are no other defects.
