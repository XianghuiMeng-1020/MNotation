# Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "Failed to process file. Please try again." (earlier version) | The old upload path swallowed validation errors | Fixed: the file is validated in the browser with the same code as the server; every problem is listed with line, field and hint. If you still see an error box, read its text — it names the problem. |
| Upload step: red ✗ and **Next** disabled | The file is invalid | Compare with `apps/web/public/examples/`; see [INPUT_FORMATS](INPUT_FORMATS.md). Limits: 10 MB, 50 000 records, 20 000 characters per record. |
| "You are not signed in (the session cookie was not accepted…)" | Cookies blocked; or the session predates this version / the account's password was reset (sessions are bound to the current password); or (older versions) Safari dropped a `Secure` cookie on plain http | Sign in again with e-mail and password; allow cookies for the site. Over http the app uses a same-origin `Lax` cookie. |
| "E-mail or password is incorrect." | Wrong password for an account that already has one | Use the password chosen at the first sign-in. There is no self-service reset: the deployment operator can clear it (`npx wrangler d1 execute mnotation_db --remote --command "UPDATE users SET password_hash=NULL, password_set_at=NULL WHERE email='user@example.org'"`); the next sign-in then sets a new password and all earlier sessions end. Verify the person's identity before doing this. |
| "Too many failed attempts…" | 10 failed sign-ins for that e-mail within 15 minutes | Wait 15 minutes. |
| "For your first sign-in, choose a password of at least 10 characters" | The account has no password yet | Choose one (10–256 characters) and remember it. |
| Phase 2 page says "not open yet" | The owner has not opened Phase 2 | Owner: *Phase 2 controls & dashboard* (project page) → choose the provider → *Open Phase 2* → *Yes, open Phase 2*. |
| *Open Phase 2* is greyed out, with "Opening Phase 2 freezes all Phase 1 labels, so it is only possible with a provider that can make suggestions…" | The provider is *Live* but this server has no provider key | Choose *Demonstration (no network, no key)*, or configure a provider (see `.dev.vars.example` / DEPLOYMENT.md), then open Phase 2. |
| "No language-model provider is configured" | No key set and the project is not in mock mode | Set a provider key (see `.dev.vars.example`) or choose *Demonstration (no network, no key)* in *Phase 2 controls & dashboard*. |
| Suggestion fails with rate-limit / timeout / auth error | The provider answered with 429 / was slow / rejected the key | Retry the unit later; nothing was recorded. An unusable model answer is stored as `invalid_output` and never offered as a label. |
| "The list was reloaded because it changed on the server" | Another tab or a retry already changed state | Check the reloaded list; decisions already recorded are final. |
| "No connection. Nothing was saved. You can retry safely" | The request did not reach the server | Press *Retry*; the same request id is reused, so it is recorded at most once. |
| Coding page: "Network error: the server could not be reached." or "The server did not answer in time." with a *Retry* button | The connection dropped, or a page request got no answer for 30 s | Press *Retry*. Nothing is lost: labels already given are saved, and this message never means you are finished. |
| `npm ci` hangs | Lifecycle (post-install) scripts of optional native packages | Use `npm ci --ignore-scripts && npm rebuild esbuild workerd` (what CI does). |
| Browser tests: Firefox "sandbox_extension_issue_file_to_process" | Local macOS sandbox restriction | Run Firefox in CI, or `npx playwright install firefox` on an unrestricted machine. |
| V1 workshop pages say "not part of this build" | They need the separate hosted V1 backend | Set `VITE_ENABLE_V1_WORKSHOP=true` only for a deployment proxied to that backend. |
