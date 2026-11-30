import { describe, expect, it } from "vitest";
import { createSessionCookieValue } from "../../auth";
import { API, Client, operatorActivation, uniq } from "./client";

/** Regression: WebKit/Safari drop `Secure` cookies on plain http, so login looked fine but every later call was "unauthorized". */
describe("session cookie attributes", () => {
  it("over http (local dev) the cookie has no Secure flag and is SameSite=Lax; HttpOnly stays on", async () => {
    const email = `cookie-${uniq()}@example.org`;
    const issued = await operatorActivation(email, "activate");
    const r = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "cookie-test-password", activation_token: issued.activation_token }) });
    expect(r.status).toBe(200);
    const sc = r.headers.get("set-cookie") ?? "";
    expect(sc).toMatch(/^mnotation_user=/);
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Lax/i);
    expect(sc).not.toMatch(/Secure/i);
  });
  it("logout clears the cookie with the same scope", async () => {
    const c = await new Client(`cookie-out-${uniq()}@example.org`).login();
    const r = await c.post("/api/auth/logout");
    expect(r.status).toBe(200);
    const sc = r.headers.get("set-cookie") ?? "";
    expect(sc).toMatch(/Max-Age=0/);
    expect(sc).toMatch(/SameSite=Lax/i);
  });
});

/** Regression: a new account's first requests, sent in parallel by the web app, raced on creating the rate-limit row
 *  (HTTP 500, "UNIQUE constraint failed: api_rate_buckets.bucket_key"). The race is timing-dependent (about 1 in 40–150
 *  rounds locally), so this stress test can miss it; the fix is a single atomic upsert. */
describe("per-account API rate limit", () => {
  it("a new account's first parallel requests all succeed", async () => {
    for (let round = 0; round < 40; round++) {
      const c = await new Client(`parallel-${uniq()}@example.org`).login();
      const statuses = (await Promise.all(Array.from({ length: 4 }, (_, i) => c.get(i % 2 ? "/api/projects" : "/api/auth/me")))).map((r) => r.status);
      expect(statuses).toEqual(Array(4).fill(200));
    }
  }, 120_000);
  it("allows 300 requests per minute and refuses the next one", async () => {
    const c = await new Client(`ratelimit-${uniq()}@example.org`).login();
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) statuses.push(...(await Promise.all(Array.from({ length: 10 }, () => c.get("/api/auth/me")))).map((r) => r.status));
    expect(statuses.filter((s) => s === 200).length).toBe(300);
    const over = await c.get("/api/auth/me");
    expect(over.status).toBe(429);
    expect(over.json.error).toBe("rate_limited");
  });
});

describe("deployed version", () => {
  it("/api/health reports the commit the Worker was deployed from", async () => {
    const h = (await (await fetch(`${API}/api/health`)).json()) as any;
    expect(h.status).toBe("ok");
    expect(h.commit).toBe("integration-test-commit");
  });
});

const signIn = (email: string, password?: string, activation?: string) =>
  fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, ...(password === undefined ? {} : { password }), ...(activation ? { activation_token: activation } : {}) }) });

describe("account passwords", () => {
  it("a new e-mail cannot set a password without an activation code; with one, later sign-ins need exactly that password", async () => {
    const email = `pw-${uniq()}@example.org`;
    const bare = await signIn(email, "first-password-123");
    expect(bare.status).toBe(401);
    expect(((await bare.json()) as any).error).toBe("activation_required");
    expect(bare.headers.get("set-cookie")).toBeNull();
    const issued = await operatorActivation(email, "activate");
    const first = await signIn(email, "first-password-123", issued.activation_token);
    expect(first.status).toBe(200);
    expect(((await first.json()) as any).password_set).toBe(true);
    const again = await signIn(email, "first-password-123");
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).password_set).toBe(false);
    const wrong = await signIn(email, "some-other-password");
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as any).error).toBe("invalid_credentials");
    expect(wrong.headers.get("set-cookie")).toBeNull();
    expect((await signIn(email.toUpperCase(), "some-other-password")).status).toBe(401);
  });
  it("e-mail-only sign-in is refused, and a short password does not burn a valid activation code", async () => {
    const email = `pw-short-${uniq()}@example.org`;
    expect((await signIn(email)).status).toBe(400);
    const issued = await operatorActivation(email, "activate");
    const short = await signIn(email, "short", issued.activation_token);
    expect(short.status).toBe(400);
    expect(((await short.json()) as any).error).toBe("password_too_short");
    const ok = await signIn(email, "long-enough-password", issued.activation_token);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).password_set).toBe(true);
  });
  it("an invited account keeps its membership and can activate only with the code the invitation returned", async () => {
    const owner = await new Client(`pw-owner-${uniq()}@example.org`).login();
    const pid = (await owner.post("/api/projects", { name: "invite " + uniq(), data_type: "sentence", coding_scheme: [{ code: "A", description: "" }, { code: "B", description: "" }] })).json.project_id;
    const invitee = new Client(`pw-invitee-${uniq()}@example.org`, "invitee-password-1");
    const invited = await owner.post(`/api/projects/${pid}/members`, { email: invitee.email, role: "coder" });
    expect(invited.status).toBe(200);
    expect(typeof invited.json.activation_token).toBe("string");
    expect(invited.text).not.toMatch(/password_hash|pbkdf2/i);
    const stranger = await signIn(invitee.email, "stranger-password-9");
    expect(stranger.status).toBe(401);
    expect(((await stranger.json()) as any).error).toBe("activation_required");
    const ok = await signIn(invitee.email, invitee.password, invited.json.activation_token);
    expect(ok.status).toBe(200);
    invitee.cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0];
    expect((await invitee.get(`/api/projects/${pid}`)).status).toBe(200);
    expect((await signIn(invitee.email, "stranger-password-9")).status).toBe(401);
    const members = (await owner.get(`/api/projects/${pid}/members`)).text;
    expect(members).not.toMatch(/password/i);
    expect((await invitee.get("/api/auth/me")).text).not.toMatch(/password|pbkdf2/i);
  });
  it("repeated failures lock the e-mail for a while, even for the right password", async () => {
    const email = `pw-lock-${uniq()}@example.org`;
    const issued = await operatorActivation(email, "activate");
    expect((await signIn(email, "the-right-password", issued.activation_token)).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await signIn(email, `wrong-password-${i}`)).status).toBe(401);
    const locked = await signIn(email, "the-right-password");
    expect(locked.status).toBe(429);
    expect(((await locked.json()) as any).error).toBe("too_many_attempts");
  });
  it("a correctly signed session is only accepted while it matches the account's current password", async () => {
    const c = await new Client(`pw-session-${uniq()}@example.org`).login();
    expect((await c.get("/api/auth/me")).status).toBe(200);
    const env = { AUTH_COOKIE_SECRET: "integration-test-secret" } as any;
    for (const pv of [undefined, "1970-01-01T00:00:00.000Z"]) {
      const cookie = await createSessionCookieValue({ email: c.email, userId: c.email, ...(pv ? { pv } : {}) }, env);
      expect((await fetch(`${API}/api/auth/me`, { headers: { cookie: `mnotation_user=${cookie}` } })).status, String(pv)).toBe(401);
    }
    // an account that never set a password has no valid session at all (e.g. sessions issued before passwords existed)
    const never = await createSessionCookieValue({ email: `never-${uniq()}@example.org` }, env);
    expect((await fetch(`${API}/api/auth/me`, { headers: { cookie: `mnotation_user=${never}` } })).status).toBe(401);
  });
});

describe("cross-site request forgery", () => {
  it("a write carrying the owner's cookie is refused from a foreign origin or as a form body, and accepted from the app's origin", async () => {
    const owner = await new Client(`csrf-owner-${uniq()}@example.org`).login();
    const pid = (await owner.post("/api/projects", { name: "csrf " + uniq(), data_type: "sentence", coding_scheme: [{ code: "A", description: "" }, { code: "B", description: "" }] })).json.project_id;
    const intruder = { email: `csrf-intruder-${uniq()}@example.org`, role: "admin" };
    const send = (headers: Record<string, string>) => fetch(`${API}/api/projects/${pid}/members`, { method: "POST", headers: { cookie: owner.cookie, ...headers }, body: JSON.stringify(intruder) });
    expect((await send({ "content-type": "application/json", origin: "https://attacker.example" })).status).toBe(403);
    expect((await send({ "content-type": "text/plain;charset=UTF-8", origin: "https://attacker.example" })).status).toBe(415);
    expect((await send({ "content-type": "text/plain" })).status).toBe(415);
    expect((await send({ "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await fetch(`${API}/api/projects/${pid}/assignments/generate`, { method: "POST", headers: { cookie: owner.cookie, origin: "null" } })).status).toBe(403);
    expect((await owner.get(`/api/projects/${pid}/members`)).json.members.map((m: any) => m.email)).not.toContain(intruder.email);
    expect((await send({ "content-type": "application/json", origin: "http://localhost:5173" })).status).toBe(200);
    expect((await owner.get(`/api/projects/${pid}/members`)).json.members.map((m: any) => m.email)).toContain(intruder.email);
  });
});

describe("identity cannot be asserted with forged credentials", () => {
  it("an unsigned Cf-Access-Jwt-Assertion is not an identity (Access is not configured here)", async () => {
    const owner = await new Client(`forge-owner-${uniq()}@example.org`).login();
    const pid = (await owner.post("/api/projects", { name: "forge " + uniq(), data_type: "sentence", coding_scheme: [{ code: "A", description: "" }, { code: "B", description: "" }] })).json.project_id;
    const b64u = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
    const forged = `${b64u({ alg: "none" })}.${b64u({ email: owner.email, sub: owner.email })}.`;
    for (const path of ["/api/auth/me", `/api/projects/${pid}`, `/api/projects/${pid}/export/provenance?format=json&table=units&identify=1`]) {
      const r = await fetch(`${API}${path}`, { headers: { "Cf-Access-Jwt-Assertion": forged } });
      expect(r.status, path).toBe(401);
    }
  });
  it("an unsigned session cookie is not an identity", async () => {
    const forged = encodeURIComponent(JSON.stringify({ email: `victim-${uniq()}@example.org` }));
    expect((await fetch(`${API}/api/auth/me`, { headers: { cookie: `mnotation_user=${forged}` } })).status).toBe(401);
  });
  it("X-User-Email header auth stays disabled", async () => {
    expect((await fetch(`${API}/api/auth/me`, { headers: { "X-User-Email": `victim-${uniq()}@example.org` } })).status).toBe(401);
  });
});
