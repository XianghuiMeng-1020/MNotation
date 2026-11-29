# Privacy and security notes

* **Data minimisation.** Exports pseudonymise participants (`P_` + 12 hex of SHA-256(project|user)). E-mail addresses are exported only with the explicit `identify=1` option (owner/admin). Unit text is excluded unless `include_text=1`.
* **Secrets.** No keys are in the repository; `.dev.vars.example` holds placeholders; `.dev.vars` is git-ignored. CI runs a pattern scan for committed secrets and uses no secrets at all. The session cookie is HMAC-signed with `AUTH_COOKIE_SECRET` (a Worker secret).
* **Cookies.** `HttpOnly`; `SameSite=None; Secure` over https (needed because web app and API are on different origins), `SameSite=Lax` over plain http for local use.
* **Roles.** Phase 2 settings, opening, batch generation, dashboard, export and ED-AL are owner/admin only; coding is limited to owner/admin/coder; a participant can only decide on their own units (server-side checks).
* **Injection.** All SQL is parameterised. CSV exports prefix cells starting with `= + - @` with `'`. React escapes rendered text; no `dangerouslySetInnerHTML` is used for user text. Imported text length and file size are bounded.
* **CORS** is an allow-list (`ALLOWED_ORIGINS`), not `*`.
* **Provenance protection.** Database triggers make H2, proposals and re-annotations immutable and freeze H1 after first AI exposure; deletion requires explicit confirmation and leaves only counts.
* **Not claimed.** No GDPR (or other legal) compliance claim is made. Lawful basis, consent, retention and hosting location are the deployer's responsibility. No claim is made that the code is free of vulnerabilities; `npm audit` results are reported in the handoff.
