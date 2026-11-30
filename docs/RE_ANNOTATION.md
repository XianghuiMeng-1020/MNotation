# ED-AL re-annotation (entropy–diversity active selection)

Purpose: choose a small set of units for a further human labelling round, preferring units where the model's sampled answers disagree (high entropy) and covering different kinds of text (diversity).
Re-annotation labels live in `reannotations`, separate from H1/A/H2, and are never mixed into the H1/A/H2 statistics.

## Procedure (v1 algorithm, ported from the V1 workshop backend)
1. Take `candidate_k` units from all units of the project (seeded shuffle). Needs a coding scheme with at least two codes and at least two units; the run does not depend on H1/H2 data.
2. For each candidate, sample the model `sample_n` times (prompt 2, temperature `temperature`).
3. Score = normalised Shannon entropy of the sampled labels (0 = all samples agree, 1 = maximally spread).
4. Stable sort by entropy (descending) and keep the top `top_h`.
5. Among those, pick `active_m` by TF-IDF cosine **k-center greedy** (start index = |seed| mod n), which spreads the selection over dissimilar texts.
V1 defaults: candidate_k 80, top_h 40, sample_n 3, active_m 20, temperature 0.7. All parameters are validated (`ED_AL_LIMITS` in `workers/api/src/edal.ts`).

## Documented deviations from V1
* Candidates are chosen by a **seeded** shuffle (mulberry32) instead of `ORDER BY RANDOM()` so a run is reproducible from its seed.
* Failed or invalid samples are **excluded** from the entropy (V1 counted them).
* Parameters are strictly validated instead of silently clamped.
* With the mock provider the scores demonstrate the pipeline only; they are not evidence of model uncertainty.

Runs are resumable (`/al/run` then `/al/run-step` until finished); publishing creates re-annotation assignments for the selected units. Participants label them at `/projects/:id/reannotate`.
The seed, parameters, scores and selection rank are stored (`al_selections`) so the selection can be audited.
