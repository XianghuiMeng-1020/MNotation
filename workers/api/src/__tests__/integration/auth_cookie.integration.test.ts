import { describe, expect, it } from "vitest";
import { API, Client, uniq } from "./client";

/** Regression: WebKit/Safari drop `Secure` cookies on plain http, so login looked fine but every later call was "unauthorized". */
describe("session cookie attributes", () => {
  it("over http (local dev) the cookie has no Secure flag and is SameSite=Lax; HttpOnly stays on", async () => {
    const r = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `cookie-${uniq()}@example.org` }) });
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
