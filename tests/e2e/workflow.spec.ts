import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Fresh-session, real-browser walk through the whole reviewer workflow for every input mode, using only the
 * public example files: login -> choose file -> parse/validate -> project creation -> persistence -> H1 coding UI
 * -> Phase 2 review (accept / change / Accept All) -> provenance export -> (sentence mode) ED-AL + re-annotation.
 * Runtime guards: no browser dialog, no page error, no HTTP 404/405/410/5xx from /api, no call to a removed endpoint.
 */
const EX = join(__dirname, "../../apps/web/public/examples");
const LABELS = ["POSITIVE", "NEGATIVE", "NEUTRAL"];
const REMOVED = [/\/api\/llm\/(run|accept|run-essay)\b/, /\/api\/units\/next/, /\/api\/session\//, /\/api\/projects\/[^/]+\/llm\/(run|accept|results)/];

const MODES = [
  { name: "sentence", file: "sentence_example.csv", type: "sentence", chunk: "row_per_item", min: 5, doc: false },
  { name: "dialogue", file: "dialogue_example.csv", type: "dialogue", chunk: "dialogue_turns", min: 5, doc: false },
  { name: "generic", file: "generic_example.json", type: "generic", chunk: "row_per_item", min: 3, doc: false },
  { name: "essay-full-context", file: "essays_example.txt", type: "document", chunk: "essay_sentences", min: 10, doc: true },
  { name: "essay-csv-paragraphs", file: "essays_example.csv", type: "document", chunk: "essay_paragraphs", min: 6, doc: true }
] as const;

function guards(page: Page) {
  const bad: string[] = [];
  page.on("dialog", async (d) => { bad.push(`dialog: ${d.message()}`); await d.dismiss(); });
  // A fetch that is still in flight when the test navigates is aborted; WebKit/Firefox surface that as an unhandled
  // rejection ("... due to access control checks" / "Load failed" / "NetworkError..."). That is navigation noise, not an app error.
  const navAbort = /due to access control checks|Load failed|NetworkError when attempting to fetch|Failed to fetch/i;
  page.on("pageerror", (e) => { if (!navAbort.test(e.message)) bad.push(`pageerror: ${e.message}`); });
  page.on("response", (r) => {
    const u = new URL(r.url());
    if (!u.pathname.startsWith("/api/")) return;
    if (REMOVED.some((re) => re.test(u.pathname))) bad.push(`removed endpoint called: ${r.request().method()} ${u.pathname}`);
    if ([404, 405, 410].includes(r.status()) || r.status() >= 500) bad.push(`${r.status()} ${r.request().method()} ${u.pathname}`);
  });
  return bad;
}

/** Responsive guard: nothing may force sideways scrolling at the current viewport. */
async function expectNoHorizontalOverflow(page: Page, where: string) {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  expect(o.sw, `${where}: page is ${o.sw}px wide in a ${o.iw}px viewport`).toBeLessThanOrEqual(o.iw + 1);
}

async function login(page: Page, tag: string, locale: "en" | "zh-Hans" = "en", email = `e2e-${tag}-${Date.now()}@example.org`, password = "e2e-password-123") {
  await page.addInitScript((l) => localStorage.setItem("labeling_locale", l), locale);
  await page.goto("/login");
  await page.locator("#login-email").fill(email);
  await page.locator("#login-password").fill(password);
  await page.locator("#login-display-name").fill(`E2E ${tag}`);
  await page.getByRole("button", { name: /→/ }).click();
  await page.waitForURL("**/projects");
}

test("an invited account cannot be claimed with only its e-mail address", async ({ page, context }) => {
  const ownerEmail = `e2e-owner-${Date.now()}@example.org`;
  await login(page, "owner", "en", ownerEmail);
  const created = await page.request.post("/api/projects", { data: { name: "invite gate", data_type: "sentence", coding_scheme: [{ code: "A", description: "" }, { code: "B", description: "" }] } });
  expect(created.ok()).toBeTruthy();
  const pid = (await created.json()).project_id as string;
  const invitee = `e2e-invitee-${Date.now()}@example.org`;
  const invited = await page.request.post(`/api/projects/${pid}/members`, { data: { email: invitee, role: "coder" } });
  expect(invited.ok()).toBeTruthy();
  const token = (await invited.json()).activation_token as string;
  expect(token.length).toBeGreaterThan(20);
  await context.clearCookies();
  await page.goto("/login");
  await page.locator("#login-email").fill(invitee);
  await page.locator("#login-password").fill("invitee-password-1");
  await page.getByRole("button", { name: /→/ }).click();
  await expect(page.getByTestId("login-error")).toContainText("activation code");
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.request.get("/api/projects")).status()).toBe(401);
  await page.locator("#login-activation").fill(token);
  await page.getByRole("button", { name: /→/ }).click();
  await page.waitForURL("**/projects");
  const mine = await page.request.get("/api/projects");
  expect(mine.ok()).toBeTruthy();
  expect(JSON.stringify(await mine.json())).toContain(pid);
});

test("Team settings: the owner invites a coder in the browser, the coder activates, and non-owners cannot invite or remove", async ({ page, browser }) => {
  const bad = guards(page);
  const stamp = Date.now();
  const ownerEmail = `e2e-team-owner-${stamp}@example.org`;
  const ownerPassword = "e2e-password-123";
  const inviteeEmail = `e2e-team-coder-${stamp}@example.org`;
  const inviteePassword = "invitee-password-1";
  const outsiderEmail = `e2e-team-out-${stamp}@example.org`;

  await login(page, "team-owner", "en", ownerEmail, ownerPassword);
  const id = await createProject(page, MODES[0], "team");
  const projectName = `E2E team ${MODES[0].name}`;

  await page.goto(`/projects/${id}/settings`);
  await page.getByRole("button", { name: "Team", exact: true }).click();
  const add = page.getByRole("button", { name: "Add Member" });
  await expect(add).toBeVisible();
  await page.getByPlaceholder("user@example.com").fill(inviteeEmail);
  await add.click();
  const tokenBox = page.getByTestId("activation-token");
  await expect(tokenBox).toContainText(inviteeEmail);
  const token = (await tokenBox.innerText()).trim().slice(inviteeEmail.length).trim();
  expect(token.length).toBeGreaterThan(20);
  await expect(page.getByText(inviteeEmail).first()).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: "Team", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add Member" })).toBeVisible();
  await expect(page.getByText(inviteeEmail).first()).toBeVisible();

  await page.getByTestId("sign-out").click();
  await page.waitForURL("**/login");
  await login(page, "team-owner", "en", ownerEmail, ownerPassword);
  await page.goto(`/projects/${id}/settings`);
  await page.getByRole("button", { name: "Team", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add Member" })).toBeVisible();

  const coderCtx = await browser.newContext();
  const coder = await coderCtx.newPage();
  const coderBad = guards(coder);
  await coder.addInitScript(() => localStorage.setItem("labeling_locale", "en"));
  await coder.goto("/login");
  await coder.locator("#login-email").fill(inviteeEmail);
  await coder.locator("#login-password").fill(inviteePassword);
  await coder.locator("#login-activation").fill(token);
  await coder.getByRole("button", { name: /→/ }).click();
  await coder.waitForURL("**/projects");
  await coder.goto(`/projects/${id}`);
  await expect(coder.getByRole("heading", { name: projectName })).toBeVisible();
  await coder.goto(`/projects/${id}/settings`);
  await coder.getByRole("button", { name: "Team", exact: true }).click();
  await expect(coder.getByText(inviteeEmail).first()).toBeVisible();
  await expect(coder.getByRole("button", { name: "Add Member" })).toHaveCount(0);
  await expect(coder.getByRole("button", { name: "common.remove" })).toHaveCount(0);

  const outCtx = await browser.newContext();
  const outsider = await outCtx.newPage();
  await login(outsider, "team-out", "en", outsiderEmail);
  await outsider.goto(`/projects/${id}/settings`);
  await outsider.getByRole("button", { name: "Team", exact: true }).click();
  await expect(outsider.getByRole("button", { name: "Add Member" })).toHaveCount(0);
  await expect(outsider.getByRole("button", { name: "common.remove" })).toHaveCount(0);

  await page.getByRole("button", { name: "common.remove" }).click();
  await expect(page.getByText(inviteeEmail)).toHaveCount(0);
  await coder.goto("/projects");
  await expect(coder.getByText(projectName)).toHaveCount(0);

  await coderCtx.close();
  await outCtx.close();
  expect(bad).toEqual([]);
  expect(coderBad).toEqual([]);
});

test("sign-in: the first sign-in sets the password, a wrong password is refused, the right one works", async ({ page, context }) => {
  const email = `e2e-pw-${Date.now()}@example.org`;
  await login(page, "pw", "en", email, "first-password-1");
  await context.clearCookies();
  await page.goto("/login");
  await page.locator("#login-email").fill(email);
  await page.locator("#login-password").fill("not-the-password");
  await page.getByRole("button", { name: /→/ }).click();
  await expect(page.getByTestId("login-error")).toHaveText("E-mail or password is incorrect.");
  await expect(page).toHaveURL(/\/login$/);
  await page.locator("#login-password").fill("first-password-1");
  await page.getByRole("button", { name: /→/ }).click();
  await page.waitForURL("**/projects");
});

test("fresh user: sees who is signed in, needs two codes to create a project, never gets placeholder codes or an AI slot in Phase 1, can sign out", async ({ page }) => {
  const bad = guards(page);
  const email = `e2e-fresh-${Date.now()}@example.org`;
  await login(page, "fresh", "en", email);
  await expect(page.getByTestId("signed-in-as")).toContainText(email);
  await expect(page.getByTestId("signed-in-as")).toBeVisible();
  await expectNoHorizontalOverflow(page, "header with a long e-mail");

  await page.goto("/projects/new");
  await page.getByTestId("wiz-name").fill("E2E fresh user");
  await page.getByTestId("wiz-next").click();
  await page.getByTestId("wiz-type-sentence").click();
  await page.getByTestId("wiz-next").click();
  await page.getByTestId("upload-input").setInputFiles(join(EX, "sentence_example.csv"));
  await expect(page.getByTestId("import-result")).toBeVisible();
  await page.getByTestId("wiz-next").click();
  await page.getByTestId("wiz-next").click();
  await expect(page.getByTestId("wiz-scheme-needed")).toBeVisible();
  await expect(page.getByTestId("wiz-next")).toBeDisabled();
  await page.getByTestId("wiz-example-codebook").click();
  await expect(page.getByTestId("wiz-next")).toBeEnabled();
  for (let i = 0; i < 3; i++) await page.getByTestId("wiz-next").click();
  await page.getByTestId("wiz-create").click();
  await page.waitForURL(/\/projects\/prj_[0-9a-f-]+$/);
  const id = page.url().split("/").pop()!;
  await expect(page.getByRole("link", { name: "Phase 2 controls & dashboard" })).toBeVisible(); // the owner can reach the controls from the project page

  await page.goto(`/projects/${id}/label`);
  await expect(page.getByTestId("label-POSITIVE")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Unit s01" })).toBeVisible();
  await expect(page.getByText(/CODE_A|Label Comparison|LLM:/)).toHaveCount(0);

  await page.getByTestId("sign-out").click();
  await page.waitForURL("**/login");
  expect((await page.request.get("/api/auth/me")).status()).toBe(401);
  // a project link opened after signing out leads to the sign-in page, not to the page with an error
  await page.goto(`/projects/${id}/review/admin`);
  await page.waitForURL("**/login");
  expect(bad).toEqual([]);
});

async function createProject(page: Page, m: (typeof MODES)[number], tag: string) {
  await page.goto("/projects/new");
  await page.getByTestId("wiz-name").fill(`E2E ${tag} ${m.name}`);
  await page.getByTestId("wiz-next").click();
  await page.getByTestId(`wiz-type-${m.type}`).click();
  await page.getByTestId("wiz-next").click();
  await page.getByTestId("upload-input").setInputFiles(join(EX, m.file));
  await expect(page.getByTestId("upload-selected")).toContainText("✓");
  await expect(page.getByTestId("import-result")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expectNoHorizontalOverflow(page, "upload step");
  await page.getByTestId("wiz-next").click();
  await page.getByTestId("chunk-mode").selectOption(m.chunk);
  await page.getByTestId("wiz-next").click();
  for (const code of LABELS) {
    await page.getByTestId("scheme-add").click();
    await page.getByTestId("scheme-code").fill(code);
    await page.getByTestId("scheme-desc").fill(`${code} label for the browser test`);
    await page.getByTestId("scheme-save").click();
  }
  for (let i = 0; i < 3; i++) await page.getByTestId("wiz-next").click(); // scheme -> mode -> invite -> review
  await page.getByTestId("wiz-create").click();
  await page.waitForURL(/\/projects\/prj_[0-9a-f-]+$/);
  return page.url().split("/").pop()!;
}

test("coding page: a codebook request that fails shows an error with a retry, never an empty or 'all done' page", async ({ page }) => {
  const bad = guards(page);
  await login(page, "retry");
  const id = await createProject(page, MODES[0], "retry");
  let failed = 0;
  await page.route(`**/api/projects/${id}/coding-scheme`, (route) => (failed++ === 0 ? route.abort("connectionreset") : route.continue()));
  await page.goto(`/projects/${id}/label`);
  await expect(page.getByTestId("labeling-error")).toBeVisible();
  await expect(page.getByText(/🎉/)).toHaveCount(0);
  await page.getByTestId("labeling-retry").click();
  await expect(page.getByTestId("label-POSITIVE")).toBeVisible();
  await expect(page.getByTestId("labeling-error")).toHaveCount(0);
  expect(failed).toBe(2);
  expect(bad).toEqual([]);
});

test("dark theme: the top bar and the coding page's progress bar are dark, so their light text stays readable", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("mnotation_theme", "dark"));
  await login(page, "dark");
  const id = await createProject(page, MODES[0], "dark");
  await page.goto(`/projects/${id}/label`);
  await expect(page.getByTestId("label-POSITIVE")).toBeVisible();
  const lum = (sel: string) => page.locator(sel).first().evaluate((el) => {
    const [r, g, b] = getComputedStyle(el).backgroundColor.match(/[\d.]+/g)!.map(Number);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  });
  expect(await lum(".top-nav")).toBeLessThan(0.3);
  expect(await lum(".progress-header")).toBeLessThan(0.3);
});

async function labelEverything(page: Page, id: string) {
  await page.goto(`/projects/${id}/label`);
  let n = 0;
  for (; n < 200; n++) {
    const btn = page.getByTestId(`label-${LABELS[n % 3]}`);
    const done = page.getByText(/🎉/);
    await expect(btn.or(done)).toBeVisible();
    if (await done.isVisible()) break;
    await btn.click();
  }
  return n;
}

for (const m of MODES) {
  test(`full workflow: ${m.name} input`, async ({ page }) => {
    const bad = guards(page);
    await login(page, m.name);
    const id = await createProject(page, m, m.name);

    // persistence: the data survives a reload and is served by the API
    await page.reload();
    // (fetch inside the page: the session cookie is Secure, which the Node-side request context would not send over http)
    const resp = await page.evaluate(async (pid) => { const r = await fetch(`/api/projects/${pid}/data-items?limit=1000`, { credentials: "include" }); return { status: r.status, body: (await r.json()) as any }; }, id);
    expect(resp.status).toBe(200);
    const count = resp.body.items.length;
    expect(count).toBeGreaterThanOrEqual(m.min);

    if (m.doc) {
      // Phase 1 for a document unit: the whole essay is shown around the unit, the unit is highlighted, no AI anywhere
      const docs = new Set(resp.body.items.map((i: any) => i.parent_doc_id));
      expect(docs.size).toBeGreaterThanOrEqual(2);
      expect(resp.body.items.every((i: any) => i.parent_doc_id && i.chunk_index > 0)).toBe(true);
      await page.goto(`/projects/${id}/label`);
      const ctx = page.getByTestId("doc-context");
      await expect(ctx).toBeVisible();
      await expect(ctx.getByTestId("doc-target")).toHaveCount(1);
      const target = (await ctx.getByTestId("doc-target").innerText()).trim();
      await expect(page.locator(".card p").filter({ hasText: target }).first()).toBeVisible(); // the unit being coded
      expect(await ctx.locator(".doc-context-body p span").count()).toBeGreaterThan(0); // other sentences of the same document
      await expect(ctx.getByTestId("doc-position")).toContainText(/of|\//);
      await expect(page.locator("body")).not.toContainText(/AI suggest|AI 建议|AI 建議/);
      await expectNoHorizontalOverflow(page, "Phase 1 with document context");
    }

    // H1 (independent human labels)
    const labelled = await labelEverything(page, id);
    expect(labelled).toBe(count);

    // administrator: use the deterministic placeholder provider, open Phase 2
    await page.goto(`/projects/${id}/review/admin`);
    await expect(page.getByTestId("phase2-admin")).toBeVisible();
    // no key on this server: Phase 2 (which freezes Phase 1) cannot be opened with the live provider
    await expect(page.getByTestId("toggle-open")).toBeDisabled();
    await expect(page.getByTestId("open-blocked")).toBeVisible();
    await page.getByTestId("set-provider").selectOption("mock");
    await page.getByTestId("toggle-open").click();
    await page.getByTestId("confirm-open").click();
    await expect(page.getByTestId("p2-status")).toContainText(/open|开放|開放|已开启|已開啟/i);

    // Phase 2 review through the real UI
    await page.goto(`/projects/${id}/review`);
    await expect(page.getByTestId("demo-badge")).toBeVisible();
    await page.getByTestId("get-all").click();
    await expect(page.getByTestId("proposal")).toHaveCount(count);
    await expectNoHorizontalOverflow(page, "review page");
    const cards = page.getByTestId("unit-card");
    if (m.doc) {
      // Phase 2: the proposal is shown next to the same document context
      const unitText = (await cards.nth(0).locator(".unit-text").innerText()).trim();
      await cards.nth(0).getByTestId("doc-toggle").click();
      await expect(cards.nth(0).getByTestId("doc-target")).toHaveText(unitText);
      await expect(cards.nth(0).getByTestId("proposal")).toBeVisible();
      await expectNoHorizontalOverflow(page, "review page with document context");
    }
    await cards.nth(0).getByTestId("accept").click();
    await expect(cards.nth(0).getByTestId("decision")).toHaveAttribute("data-interaction", "accept");
    await cards.nth(1).getByTestId("change").click();
    const aiLabel = await cards.nth(1).getByTestId("ai-label").textContent();
    const other = LABELS.find((l) => l !== aiLabel)!;
    await cards.nth(1).getByTestId("override-select").selectOption(other);
    await cards.nth(1).getByTestId("override-submit").click();
    await expect(cards.nth(1).getByTestId("decision")).toHaveAttribute("data-interaction", "override");
    await page.getByTestId("accept-all").click();
    await expect(page.getByTestId("accept-all-dialog")).toBeVisible();
    // the confirmation buttons are fully on screen without scrolling, also on a phone with a long list
    await expect(page.getByTestId("accept-all-confirm")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("accept-all-cancel")).toBeInViewport({ ratio: 1 });
    await page.getByTestId("accept-all-confirm").click();
    await expect(page.getByTestId("p2-notice")).toBeVisible();
    await expect(page.getByTestId("decision")).toHaveCount(count);
    await expect(page.getByTestId("accept-all")).toBeDisabled();

    // refresh safety: decisions persist, nothing re-appears as pending
    await page.reload();
    await expect(page.getByTestId("decision")).toHaveCount(count);

    // dashboard + provenance export
    await page.goto(`/projects/${id}/review/admin`);
    await expect(page.getByTestId("dash-h2")).toHaveText(String(count));
    await expectNoHorizontalOverflow(page, "admin page");
    await expect(page.getByTestId("dash-override")).toHaveText("1");
    await expect(page.getByTestId("dash-bulk")).toHaveText(String(count - 2));
    await page.getByTestId("data-dictionary").locator("summary").click();
    await expect(page.getByTestId("data-dictionary").locator("td").filter({ hasText: /^source_id$/ })).toBeVisible();
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-units-csv").click()]);
    const csv = readFileSync((await dl.path())!, "utf8");
    const header = csv.replace(/^\uFEFF/, "").split("\n")[0];
    for (const col of ["h1_label", "ai_label", "h2_label", "transition_category", "h1_independence", "doc_id", "unit_index_in_doc", "context_scope"]) expect(header).toContain(col);
    expect(csv.split("\n").filter(Boolean).length - 1).toBe(count);
    if (m.doc) {
      const units = await page.evaluate(async (pid) => (await (await fetch(`/api/projects/${pid}/export/provenance?table=units&format=json`, { credentials: "include" })).json()).records, id);
      expect(units.every((u: any) => u.doc_id && u.unit_index_in_doc > 0 && u.context_scope === "document")).toBe(true);
    }
    expect(csv).not.toMatch(/e2e-[a-z-]+-\d+@example\.org/); // no e-mail address in the pseudonymised export

    expect(bad).toEqual([]);
  });
}

test("sentence mode: ED-AL run, publish and re-annotation in the browser", async ({ page }) => {
  const bad = guards(page);
  const m = MODES[0];
  await login(page, "edal");
  const id = await createProject(page, m, "edal");
  await labelEverything(page, id);
  await page.goto(`/projects/${id}/review/admin`);
  await page.getByTestId("set-provider").selectOption("mock");
  await page.getByTestId("toggle-open").click();
  await page.getByTestId("confirm-open").click();
  await page.goto(`/projects/${id}/review`);
  await expect(page.getByTestId("unit-card").first()).toBeVisible();
  await page.getByTestId("get-all").click();
  const unitCount = await page.getByTestId("unit-card").count();
  await expect(page.getByTestId("proposal")).toHaveCount(unitCount, { timeout: 60_000 });
  await page.getByTestId("accept-all").click();
  await page.getByTestId("accept-all-confirm").click();
  await expect(page.getByTestId("p2-notice")).toBeVisible();
  await expect(page.getByTestId("decision")).toHaveCount(unitCount);

  await page.goto(`/projects/${id}/review/admin`);
  // Filled while the page is still loading its data: no edit may be lost (01 D44).
  const edal = { candidate_k: "10", top_h: "5", sample_n: "2", active_m: "3", seed: "42" };
  for (const [k, v] of Object.entries(edal)) await page.getByTestId(`edal-${k}`).fill(v);
  for (const [k, v] of Object.entries(edal)) await expect(page.getByTestId(`edal-${k}`)).toHaveValue(v);
  await page.getByTestId("edal-run").click();
  await expect(page.getByTestId("edal-msg")).toBeVisible({ timeout: 60_000 });
  expect(await page.getByTestId("edal-msg").innerText()).not.toMatch(/failed|失败/i);
  await expect(page.getByTestId("edal-table")).toBeVisible();
  await expect(page.getByTestId("edal-table").locator("tbody tr")).toHaveCount(3);
  await page.getByTestId("edal-publish").click();
  await expect(page.getByTestId("edal-published")).toBeVisible();

  await page.goto(`/projects/${id}/reannotate`);
  const cards = page.getByTestId("re-card");
  await expect(cards.first()).toBeVisible();
  const n = await cards.count();
  expect(n).toBe(3);
  for (let i = 0; i < n; i++) {
    await cards.nth(i).getByTestId("re-label-POSITIVE").click();
    await cards.nth(i).getByTestId("re-submit").click();
    await expect(cards.nth(i).getByTestId("re-saved")).toBeVisible();
  }
  await page.reload();
  await expect(page.getByTestId("re-saved")).toHaveCount(3);
  expect(bad).toEqual([]);
});

test("Accept All cannot run early or silently partially: slow and failed suggestions, exact batch, recovery", async ({ page }) => {
  const bad = guards(page);
  await login(page, "early");
  const id = await createProject(page, MODES[0], "early");
  await labelEverything(page, id);
  await page.goto(`/projects/${id}/review/admin`);
  await page.getByTestId("set-provider").selectOption("mock");
  await page.getByTestId("toggle-open").click();
  await page.getByTestId("confirm-open").click();
  await expect(page.getByTestId("p2-status")).toContainText(/open/i);

  await page.goto(`/projects/${id}/review`);
  const cards = page.getByTestId("unit-card");
  await expect(cards.first()).toBeVisible();
  const count = await cards.count();
  const failedId = await cards.nth(1).getAttribute("data-item-id");
  // every suggestion request is slow; the one for the second unit fails with a provider error
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  await page.route("**/phase2/proposal", async (route) => {
    await gate;
    const body = route.request().postDataJSON();
    if (body.item_id === failedId) return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "llm_upstream_error", message: "The AI provider failed unexpectedly." }) });
    return route.continue();
  });
  await page.getByTestId("get-all").click();
  // while suggestions are loading Accept All is disabled and says why; forcing a click does nothing
  const aa = page.getByTestId("accept-all");
  await expect(aa).toBeDisabled();
  await expect(aa).toContainText(/Waiting/i);
  await aa.click({ force: true });
  await expect(page.getByTestId("accept-all-dialog")).toHaveCount(0);
  release();

  // readiness is stated: count-1 ready, 1 failed; the failed unit is marked failed, not reviewed
  const ready = page.getByTestId("p2-readiness");
  await expect(ready).toHaveAttribute("data-ready", String(count - 1), { timeout: 60_000 });
  await expect(ready).toHaveAttribute("data-failed", "1");
  const failedCard = page.locator(`[data-testid="unit-card"][data-item-id="${failedId}"]`);
  await expect(failedCard).toHaveAttribute("data-state", "failed");
  await expect(failedCard.getByTestId("unit-error")).toBeVisible();
  await expect(failedCard.getByTestId("decision")).toHaveCount(0);

  // the dialog names exactly the units that will be accepted and says that one is left out
  await expect(aa).toBeEnabled();
  await aa.click();
  const dlg = page.getByTestId("accept-all-dialog");
  await expect(dlg.getByTestId("accept-all-partial")).toBeVisible();
  const listed = dlg.getByTestId("accept-all-item");
  await expect(listed).toHaveCount(count - 1);
  const listedIds = await listed.evaluateAll((els) => els.map((e) => e.getAttribute("data-item-id")));
  expect(listedIds).not.toContain(failedId);
  await dlg.getByTestId("accept-all-confirm").click();
  await expect(page.getByTestId("p2-notice")).toContainText(String(count - 1));
  await expect(page.getByTestId("p2-notice")).toContainText(/still waiting/i);
  await expect(page.getByTestId("decision")).toHaveCount(count - 1);
  await expect(failedCard.getByTestId("decision")).toHaveCount(0);
  // completion status is not overstated
  await expect(page.getByTestId("p2-progress")).toContainText(`${count - 1} of ${count}`);

  // recovery: the provider works again; the unit gets its suggestion and is decided individually
  await page.unroute("**/phase2/proposal");
  await failedCard.getByTestId("get-suggestion").click();
  await expect(failedCard.getByTestId("proposal")).toBeVisible();
  await failedCard.getByTestId("accept").click();
  await expect(failedCard.getByTestId("decision")).toHaveAttribute("data-interaction", "accept");
  await expect(page.getByTestId("p2-progress")).toContainText(`${count} of ${count}`);

  // server record: one batch with exactly the listed units, the recovered unit as an individual accept
  const recs = await page.evaluate(async (pid) => (await (await fetch(`/api/projects/${pid}/export/provenance?table=units&format=json`, { credentials: "include" })).json()).records, id);
  const bulk = recs.filter((r: any) => r.interaction_type === "bulk_accept");
  expect(bulk.map((r: any) => r.item_id).sort()).toEqual([...listedIds].sort());
  expect(new Set(bulk.map((r: any) => r.bulk_batch_id)).size).toBe(1);
  expect(recs.find((r: any) => r.item_id === failedId).interaction_type).toBe("accept");
  expect(bad.filter((b) => !/^502 POST \/api\/projects\/[^/]+\/phase2\/proposal$/.test(b))).toEqual([]); // the injected failure only
});

test("malformed files are rejected with a readable message and the wizard cannot proceed", async ({ page }) => {
  const bad = guards(page);
  await login(page, "invalid");
  for (const f of ["invalid/no_text.csv", "invalid/not_an_array.json", "invalid/unclosed_quote.csv", "invalid/empty.csv"]) {
    await page.goto("/projects/new");
    await page.getByTestId("wiz-name").fill(`bad ${f}`);
    await page.getByTestId("wiz-next").click();
    await page.getByTestId("wiz-next").click();
    await page.getByTestId("upload-input").setInputFiles(join(EX, f));
    await expect(page.getByTestId("import-result")).toContainText(/./);
    await expect(page.getByTestId("upload-selected")).toContainText("✗");
    await expect(page.getByTestId("wiz-next")).toBeDisabled(); // cannot proceed with an invalid file
    await expect(page.getByTestId("import-issues")).toBeVisible();
    expect(await page.getByTestId("import-issues").innerText()).not.toMatch(/Failed to process file|\[object|undefined|^\s*$/);
  }
  expect(bad).toEqual([]);
});

test("Simplified Chinese UI: the Phase 2 pages render translated text", async ({ page }) => {
  const bad = guards(page);
  await login(page, "zh", "zh-Hans");
  const id = await createProject(page, MODES[0], "zh");
  await page.goto(`/projects/${id}/review`);
  await expect(page.getByTestId("p2-closed")).toContainText("第二阶段");
  await expect(page.locator("body")).not.toContainText(/\bp2\.[a-z]/);
  expect(bad).toEqual([]);
});

test("old /llm bookmark redirects to the Phase 2 review page", async ({ page }) => {
  await login(page, "redir");
  const id = await createProject(page, MODES[0], "redir");
  await page.goto(`/projects/${id}/llm`);
  await expect(page).toHaveURL(new RegExp(`/projects/${id}/review$`));
});
