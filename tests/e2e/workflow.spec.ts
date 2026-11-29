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
  { name: "sentence", file: "sentence_example.csv", type: "sentence", chunk: "row_per_item", min: 5 },
  { name: "dialogue", file: "dialogue_example.csv", type: "dialogue", chunk: "dialogue_turns", min: 5 },
  { name: "generic", file: "generic_example.json", type: "generic", chunk: "row_per_item", min: 3 },
  { name: "essay-full-context", file: "essay_full_context_example.txt", type: "document", chunk: "sentences", min: 5 }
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

async function login(page: Page, tag: string, locale: "en" | "zh-Hans" = "en") {
  await page.addInitScript((l) => localStorage.setItem("labeling_locale", l), locale);
  await page.goto("/login");
  await page.locator("#login-email").fill(`e2e-${tag}-${Date.now()}@example.org`);
  await page.locator("#login-display-name").fill(`E2E ${tag}`);
  await page.getByRole("button", { name: /→/ }).click();
  await page.waitForURL("**/projects");
}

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

    // H1 (independent human labels)
    const labelled = await labelEverything(page, id);
    expect(labelled).toBe(count);

    // administrator: use the deterministic placeholder provider, open Phase 2
    await page.goto(`/projects/${id}/review/admin`);
    await expect(page.getByTestId("phase2-admin")).toBeVisible();
    await page.getByTestId("set-provider").selectOption("mock");
    await page.getByTestId("toggle-open").click();
    await expect(page.getByTestId("p2-status")).toContainText(/open|开放|開放|已开启|已開啟/i);

    // Phase 2 review through the real UI
    await page.goto(`/projects/${id}/review`);
    await expect(page.getByTestId("demo-badge")).toBeVisible();
    await page.getByTestId("get-all").click();
    await expect(page.getByTestId("proposal")).toHaveCount(count);
    await expectNoHorizontalOverflow(page, "review page");
    const cards = page.getByTestId("unit-card");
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
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-units-csv").click()]);
    const csv = readFileSync((await dl.path())!, "utf8");
    const header = csv.replace(/^\uFEFF/, "").split("\n")[0];
    for (const col of ["h1_label", "ai_label", "h2_label", "transition_category", "h1_independence"]) expect(header).toContain(col);
    expect(csv.split("\n").filter(Boolean).length - 1).toBe(count);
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
  await page.getByTestId("edal-candidate_k").fill("10");
  await page.getByTestId("edal-top_h").fill("5");
  await page.getByTestId("edal-sample_n").fill("2");
  await page.getByTestId("edal-active_m").fill("3");
  await page.getByTestId("edal-seed").fill("42");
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
