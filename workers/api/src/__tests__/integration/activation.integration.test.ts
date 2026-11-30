import { describe, expect, it } from "vitest";
import { API, Client, importFile, newProject, operatorActivation, uniq } from "./client";

const signIn = (email: string, password: string, activation?: string) =>
  fetch(`${API}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, ...(activation ? { activation_token: activation } : {}) })
  });

describe("activation codes", () => {
  it("knowing an owner's e-mail does not claim the account or its project", async () => {
    const owner = await new Client(`own-${uniq()}@example.org`, "owner-password-1").login();
    const pid = (await owner.post("/api/projects", { name: "owned " + uniq(), data_type: "sentence", coding_scheme: [{ code: "A", description: "" }, { code: "B", description: "" }] })).json.project_id;
    const stranger = await signIn(owner.email, "stranger-password-9");
    expect(stranger.status).toBe(401);
    expect(((await stranger.json()) as { error: string }).error).toBe("invalid_credentials");
    expect(stranger.headers.get("set-cookie")).toBeNull();
    expect((await owner.get(`/api/projects/${pid}`)).status).toBe(200);
    expect((await signIn(owner.email, "owner-password-1")).status).toBe(200);
  });

  it("rejects a replayed code, a code for a different e-mail, and an expired code", async () => {
    const email = `act-${uniq()}@example.org`;
    const issued = await operatorActivation(email, "activate");
    expect(Object.keys(issued).sort()).toEqual(["activation_expires_at", "activation_token", "email", "purpose"]);
    const other = await signIn(`other-${uniq()}@example.org`, "other-password-1", issued.activation_token);
    expect(other.status).toBe(401);
    expect(((await other.json()) as { error: string }).error).toBe("activation_required");
    const ok = await signIn(email, "chosen-password-1", issued.activation_token);
    expect(ok.status).toBe(200);
    const replay = await signIn(email, "another-password-1", issued.activation_token);
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as { error: string }).error).toBe("invalid_credentials");
    expect((await signIn(email, "chosen-password-1")).status).toBe(200);
    expect((await signIn(email, "another-password-1")).status).toBe(401);

    const fresh = `exp-${uniq()}@example.org`;
    const short = await operatorActivation(fresh, "activate", { ttl_seconds: 1 });
    await new Promise((r) => setTimeout(r, 1500));
    const expired = await signIn(fresh, "chosen-password-1", short.activation_token);
    expect(expired.status).toBe(401);
    expect(((await expired.json()) as { error: string }).error).toBe("activation_required");
  });

  it("one code cannot set two different passwords, and two codes cannot both set the password", async () => {
    const once = `race1-${uniq()}@example.org`;
    const token = (await operatorActivation(once, "activate")).activation_token;
    const same = await Promise.all([signIn(once, "password-alpha-1", token), signIn(once, "password-beta-22", token)]);
    const statuses = same.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses[0]).toBe(200);
    expect([401, 409]).toContain(statuses[1]);
    expect(same.find((r) => r.status !== 200)?.headers.get("set-cookie") ?? null).toBeNull();
    const alpha = (await signIn(once, "password-alpha-1")).status;
    const beta = (await signIn(once, "password-beta-22")).status;
    expect([alpha, beta].sort((a, b) => a - b)).toEqual([200, 401]);

    const email = `race2-${uniq()}@example.org`;
    const [a, b] = await Promise.all([operatorActivation(email, "activate"), operatorActivation(email, "activate")]);
    const raced = await Promise.all([signIn(email, "password-one-111", a.activation_token), signIn(email, "password-two-222", b.activation_token)]);
    const racedStatuses = raced.map((r) => r.status).sort((x, y) => x - y);
    expect(racedStatuses[0]).toBe(200);
    expect([401, 409]).toContain(racedStatuses[1]);
    expect(raced.find((r) => r.status !== 200)?.headers.get("set-cookie") ?? null).toBeNull();
    const one = (await signIn(email, "password-one-111")).status;
    const two = (await signIn(email, "password-two-222")).status;
    expect([one, two].sort()).toEqual([200, 401]);
  });

  it("a password reset replaces the password and ends old sessions, and cannot claim an account that has no password", async () => {
    const email = `reset-${uniq()}@example.org`;
    const passwordless = await fetch(`${API}/api/auth/password-reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, activation_token: "not-a-real-activation-code", password: "new-password-123" }) });
    expect(passwordless.status).toBe(401);
    expect(((await passwordless.json()) as { error: string }).error).toBe("reset_rejected");
    await expect(operatorActivation(email, "reset")).rejects.toThrow(/400/);

    const user = await new Client(email, "old-password-123").login();
    expect((await user.get("/api/auth/me")).status).toBe(200);
    const issued = await operatorActivation(email, "reset");
    const asLogin = await signIn(`nope-${uniq()}@example.org`, "new-password-123", issued.activation_token);
    expect(asLogin.status).toBe(401);
    const reset = await fetch(`${API}/api/auth/password-reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, activation_token: issued.activation_token, password: "new-password-123" }) });
    expect(reset.status).toBe(200);
    expect(reset.headers.get("set-cookie")).toBeNull();
    expect((await user.get("/api/auth/me")).status).toBe(401);
    expect((await signIn(email, "old-password-123")).status).toBe(401);
    expect((await signIn(email, "new-password-123")).status).toBe(200);
    const again = await fetch(`${API}/api/auth/password-reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, activation_token: issued.activation_token, password: "yet-another-password" }) });
    expect(again.status).toBe(401);
    expect((await signIn(email, "new-password-123")).status).toBe(200);
  });

  it("the operator route is hidden from a requester without the operator credential, and a demonstration account is marked demo", async () => {
    const email = `op-${uniq()}@example.org`;
    const missing = await fetch(`${API}/api/operator/activations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, purpose: "activate" }) });
    expect(missing.status).toBe(401);
    const wrong = await fetch(`${API}/api/operator/activations`, { method: "POST", headers: { authorization: "Bearer not-the-operator-token", "content-type": "application/json" }, body: JSON.stringify({ email, purpose: "activate" }) });
    expect(wrong.status).toBe(401);
    const issued = await operatorActivation(email, "activate", { demo: true });
    expect(issued.email).toBe(email);
    const user = await new Client(email, "demo-password-1").login(issued.activation_token);
    const pid = await newProject(user, "demo " + uniq());
    expect((await user.post(`/api/projects/${pid}/phase2/settings`, { llm_provider: "live" })).status).toBe(200);
    const imp = await importFile(user, pid, new TextEncoder().encode('id,text\nu1,"hello there"\n'), "csv");
    expect(imp.proc?.status, imp.proc?.text).toBe(200);
    const items = (await user.get(`/api/projects/${pid}/data-items?limit=5`)).json.items as Array<{ item_id: string }>;
    expect((await user.post(`/api/projects/${pid}/assignments/generate`)).status).toBe(200);
    const submitted = await user.post(`/api/projects/${pid}/labeling/submit`, { item_id: items[0].item_id, label: "NEUTRAL", phase: "normal" });
    expect(submitted.status, submitted.text).toBe(200);
    expect((await user.post(`/api/projects/${pid}/phase2/open`, { open: true })).status).toBe(200);
    const proposal = await user.post(`/api/projects/${pid}/phase2/proposal`, { item_id: items[0].item_id, prompt_condition: "prompt1" });
    expect(proposal.status, proposal.text).toBe(200);
    expect(proposal.json.proposal.provider).toBe("mock-deterministic");
  });
});
