import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Miniflare } from "miniflare";
import { createSessionCookieValue, crossSiteRefusal, hashPassword, parseSessionCookieValue, passwordIterations, verifyAccessJwt, verifyPassword } from "../auth";
import { __test_helpers } from "../index";

describe("auth cookie signature", () => {
  it("valid signed cookie parses successfully", async () => {
    const env = { AUTH_COOKIE_SECRET: "test-secret" };
    const cookie = await createSessionCookieValue(
      { email: "u@example.com", name: "U", userId: "email:u@example.com" },
      env as any
    );
    const identity = await parseSessionCookieValue(cookie, env as any);
    expect(identity?.email).toBe("u@example.com");
    expect(identity?.userId).toBe("email:u@example.com");
  });

  it("tampered cookie is rejected", async () => {
    const env = { AUTH_COOKIE_SECRET: "test-secret" };
    const cookie = await createSessionCookieValue(
      { email: "u@example.com", name: "U", userId: "email:u@example.com" },
      env as any
    );
    const tampered = `${decodeURIComponent(cookie)}x`;
    const identity = await parseSessionCookieValue(encodeURIComponent(tampered), env as any);
    expect(identity).toBeNull();
  });

  it("unsigned cookies are rejected, also when no secret is configured", async () => {
    const forged = encodeURIComponent(JSON.stringify({ email: "owner@example.com", userId: "owner@example.com" }));
    expect(await parseSessionCookieValue(forged, {} as any)).toBeNull();
    expect(await parseSessionCookieValue(forged, { AUTH_COOKIE_SECRET: "s" } as any)).toBeNull();
    const signed = await createSessionCookieValue({ email: "u@example.com" }, { AUTH_COOKIE_SECRET: "s" } as any);
    expect(await parseSessionCookieValue(signed, {} as any)).toBeNull();
  });
});

describe("account password hashing", () => {
  it("verifies the right password only, with a fresh salt per hash", async () => {
    const h1 = await hashPassword("correct horse battery", 10_000);
    const h2 = await hashPassword("correct horse battery", 10_000);
    expect(h1).toMatch(/^pbkdf2-sha256\$10000\$[\w-]+\$[\w-]+$/);
    expect(h1).not.toBe(h2);
    expect(await verifyPassword("correct horse battery", h1)).toBe(true);
    expect(await verifyPassword("correct horse batterY", h1)).toBe(false);
    expect(await verifyPassword("", h1)).toBe(false);
  });
  it("rejects malformed or out-of-range stored hashes instead of throwing", async () => {
    for (const bad of ["", "plain", "md5$1$a$b", "pbkdf2-sha256$0$a$b", "pbkdf2-sha256$999999$a$b", "pbkdf2-sha256$x$a$b", "pbkdf2-sha256$10000$$"]) {
      expect(await verifyPassword("x", bad), bad).toBe(false);
    }
  });
  it("iteration setting is clamped to 10 000–100 000", () => {
    expect(passwordIterations({})).toBe(100_000);
    expect(passwordIterations({ PASSWORD_HASH_ITERATIONS: "50000" })).toBe(50_000);
    expect(passwordIterations({ PASSWORD_HASH_ITERATIONS: "5" })).toBe(10_000);
    expect(passwordIterations({ PASSWORD_HASH_ITERATIONS: "9999999" })).toBe(100_000);
    expect(passwordIterations({ PASSWORD_HASH_ITERATIONS: "abc" })).toBe(100_000);
  });
});

describe("Cloudflare Access assertion", () => {
  const TEAM = "team.cloudflareaccess.com", AUD = "aud-123";
  const env = { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD };
  const b64u = (x: string | Uint8Array) => Buffer.from(x).toString("base64url");
  let keys: CryptoKeyPair, other: CryptoKeyPair;
  const sign = async (payload: Record<string, unknown>, kp = keys, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }) => {
    const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(data)));
    return `${data}.${b64u(sig)}`;
  };
  const good = () => ({ iss: `https://${TEAM}`, aud: [AUD], email: "a@example.org", exp: Math.floor(Date.now() / 1000) + 300 });

  beforeAll(async () => {
    const gen = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
    [keys, other] = await Promise.all([gen(), gen()]);
    const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === `https://${TEAM}/cdn-cgi/access/certs` ? new Response(JSON.stringify({ keys: [jwk] })) : new Response("", { status: 404 }))));
  });
  afterAll(() => vi.unstubAllGlobals());

  it("a correctly signed token for this team and audience is accepted", async () => {
    expect((await verifyAccessJwt(await sign(good()), env))?.email).toBe("a@example.org");
  });
  it("is ignored entirely when Access is not configured", async () => {
    expect(await verifyAccessJwt(await sign(good()), {})).toBeNull();
    expect(await verifyAccessJwt(await sign(good()), { CF_ACCESS_TEAM_DOMAIN: TEAM })).toBeNull();
  });
  it("rejects forged, unsigned, expired and foreign tokens", async () => {
    const unsigned = `${b64u(JSON.stringify({ alg: "none" }))}.${b64u(JSON.stringify(good()))}.`;
    expect(await verifyAccessJwt(unsigned, env)).toBeNull();
    expect(await verifyAccessJwt(await sign(good(), other), env)).toBeNull(); // signed with a key the team did not publish
    expect(await verifyAccessJwt(await sign({ ...good(), exp: Math.floor(Date.now() / 1000) - 1 }), env)).toBeNull();
    expect(await verifyAccessJwt(await sign({ ...good(), aud: ["someone-else"] }), env)).toBeNull();
    expect(await verifyAccessJwt(await sign({ ...good(), iss: "https://evil.cloudflareaccess.com" }), env)).toBeNull();
    expect(await verifyAccessJwt(await sign(good(), keys, { alg: "HS256", kid: "k1" }), env)).toBeNull();
    const [h, , s] = (await sign(good())).split(".");
    expect(await verifyAccessJwt(`${h}.${b64u(JSON.stringify({ ...good(), email: "owner@example.org" }))}.${s}`, env)).toBeNull(); // payload swapped
  });
});

describe("submit validation helper", () => {
  it("rejects invalid label", () => {
    const res = __test_helpers.validateLabelingSubmission({
      label: "X",
      allowedLabels: new Set(["A", "B"]),
      itemExists: true,
      assignmentStatus: "todo"
    });
    expect(res?.error).toBe("invalid_label");
  });

  it("passes valid state", () => {
    const res = __test_helpers.validateLabelingSubmission({
      label: "A",
      allowedLabels: new Set(["A", "B"]),
      itemExists: true,
      assignmentStatus: "todo"
    });
    expect(res).toBeNull();
  });
});

describe("export cursor pagination helper", () => {
  it("computes next cursor and hasMore", () => {
    const paging = __test_helpers.computePagingFromRows(3, 2, [
      [{ rowid: 4 }, { rowid: 5 }],
      [{ rowid: 9 }],
      []
    ]);
    expect(paging.nextCursor).toBe(9);
    expect(paging.hasMore).toBe(true);
  });
});

describe("quota helper", () => {
  it("function exists for quota path tests", () => {
    expect(typeof __test_helpers.consumeCustomPromptQuota).toBe("function");
  });
});

describe("miniflare availability", () => {
  it("can construct miniflare instance", async () => {
    const mf = new Miniflare({
      script: "addEventListener('fetch', (event) => event.respondWith(new Response('ok')));"
    });
    const res = await mf.dispatchFetch("http://localhost/");
    expect(await res.text()).toBe("ok");
    await mf.dispose();
  });
});

describe("cross-site request guard", () => {
  const allowed = new Set(["https://mnotation.pages.dev"]);
  const req = (o: Partial<Parameters<typeof crossSiteRefusal>[0]>) => crossSiteRefusal({ method: "POST", url: "https://mnotation-api.example.workers.dev/api/projects/p/members", contentType: "application/json", ...o }, allowed);
  it("lets reads, allowed origins, the API's own host and non-browser clients through", () => {
    expect(req({ method: "GET", origin: "https://attacker.example" })).toBeNull();
    expect(req({ origin: "https://mnotation.pages.dev" })).toBeNull();
    expect(req({ origin: "https://mnotation-api.example.workers.dev" })).toBeNull();
    expect(req({ url: "http://127.0.0.1:8787/api/x", origin: "http://127.0.0.1:5173", host: "127.0.0.1:5173" })).toBeNull();
    expect(req({ origin: undefined })).toBeNull();
    expect(req({ contentType: undefined, origin: undefined })).toBeNull();
  });
  it("refuses writes from foreign or opaque origins", () => {
    expect(req({ origin: "https://attacker.example" })).toEqual({ status: 403, error: "forbidden_origin" });
    expect(req({ method: "DELETE", origin: "https://mnotation.pages.dev.attacker.example" })?.status).toBe(403);
    expect(req({ origin: "null" })?.status).toBe(403);
    expect(req({ contentType: undefined, origin: "https://attacker.example" })?.status).toBe(403);
  });
  it("refuses body types a cross-site form can send, even without Origin", () => {
    for (const t of ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      expect(req({ contentType: t, origin: undefined })).toEqual({ status: 415, error: "unsupported_content_type" });
      expect(req({ contentType: t, origin: "https://mnotation.pages.dev" })?.status).toBe(415);
    }
  });
});
