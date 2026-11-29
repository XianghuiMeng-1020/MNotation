# Privacy and security notes

* **Data minimisation.** Exports pseudonymise participants (`P_` + 12 hex of SHA-256(project|user)). E-mail addresses are exported only with the explicit `identify=1` option (owner/admin). Unit text is excluded unless `include_text=1`.
* **Secrets.** No keys are in the repository; `.dev.vars.example` holds placeholders; `.dev.vars` is git-ignored. CI runs a pattern scan for committed secrets and uses no secrets at all. The session cookie is HMAC-signed with `AUTH_COOKIE_SECRET` (a Worker secret).
* **Sign-in.** E-mail + password. The first sign-in with an e-mail sets the account's password (≥ 10 characters; stored only as a salted PBKDF2-SHA256 hash, 100 000 iterations by default); later sign-ins must match it; 10 failed attempts lock that e-mail for 15 minutes. Session cookies are bound to the account's current password, so sessions issued before an account had a password, or before its password was reset, are not accepted. E-mail ownership is **not** verified (no e-mail is sent): an account that has never signed in, including an invited one, belongs to whoever signs in with it first — invite people only shortly before they sign in, and owners of existing accounts should sign in right after an upgrade.
  Behind Cloudflare Access (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` set), the `Cf-Access-Jwt-Assertion` is verified (RS256 signature against the team's keys, audience, issuer, expiry); without that configuration the header is ignored.
* **Cross-site requests.** Requests that change data are refused when the browser reports an origin that is neither in `ALLOWED_ORIGINS` nor the API's own host, and when the body is a form or plain-text body (the API reads JSON only). Add every origin the web app is served from (custom domains included) to `ALLOWED_ORIGINS`.
* **Cookies.** `HttpOnly`; `SameSite=None; Secure` over https (needed because web app and API are on different origins), `SameSite=Lax` over plain http for local use.
* **Roles.** Phase 2 settings, opening, batch generation, dashboard, export and ED-AL are owner/admin only; coding is limited to owner/admin/coder; a participant can only decide on their own units (server-side checks).
* **Injection.** All SQL is parameterised. CSV exports prefix cells starting with `= + - @` with `'`. React escapes rendered text; no `dangerouslySetInnerHTML` is used for user text. Imported text length and file size are bounded.
* **CORS** is an allow-list (`ALLOWED_ORIGINS`), not `*`.
* **Provenance protection.** Database triggers make H2, proposals and re-annotations immutable and freeze H1 after first AI exposure; deletion requires explicit confirmation and leaves only counts.
* **What is sent to an LLM provider** (only when a real provider is configured; the *mock* provider sends nothing anywhere):
  the prompt text of the chosen condition (zero-shot `prompt1`, few-shot `prompt2` with its examples, or the owner's custom prompt),
  the list of allowed labels, and the unit text. For essay / document units in `document` scope (the default) the essay around the unit
  (at most 8 000 characters, unit marked) is sent as well. Participant identities, e-mail addresses, H1 labels and earlier decisions are
  **never** sent. The optional "suggest a codebook" helper sends up to the first 800 characters of a few sample units.
  Choose the `unit` scope or the mock provider if essay text must not leave your deployment.
* **Not claimed.** No GDPR (or other legal) compliance claim is made. Lawful basis, consent, retention and hosting location are the deployer's responsibility. No claim is made that the code is free of vulnerabilities; `npm audit` results are reported in the handoff.
