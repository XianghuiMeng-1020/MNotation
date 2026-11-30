import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const API = process.env.API_BASE ?? "http://localhost:8799";
export const EXAMPLES = resolve(__dirname, "../../../../../apps/web/public/examples");
export const exampleBytes = (rel: string) => new Uint8Array(readFileSync(resolve(EXAMPLES, rel)));
export const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** Caps simultaneous HTTP connections from the test process (a local dev server resets sockets beyond a few hundred). Sessions stay concurrent; only the number of in-flight sockets is bounded. */
const MAX_IN_FLIGHT = Number(process.env.IT_MAX_IN_FLIGHT ?? 48);
let inFlight = 0;
const waiters: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  while (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => waiters.push(r));
  inFlight++;
  try { return await fn(); } finally { inFlight--; waiters.shift()?.(); }
}

/** Counted so that a run which needed retries says so (printed by the integration setup). */
export const devRuntime = { restartRetries: 0 };

export class Client {
  cookie = "";
  constructor(public email: string, public password = `test-password-${email}`) {}
  async login(activationToken?: string): Promise<this> {
    const send = (token?: string) => slot(() => fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: this.email, password: this.password, ...(token ? { activation_token: token } : {}) }) }));
    let r = await send(activationToken);
    if (r.status === 401 && !activationToken) {
      const body = await r.clone().json().catch(() => null) as { error?: string } | null;
      if (body?.error === "activation_required") {
        const issued = await operatorActivation(this.email, "activate");
        r = await send(issued.activation_token);
      }
    }
    if (!r.ok) throw new Error(`login failed ${r.status} ${await r.text()}`);
    const sc = r.headers.get("set-cookie") ?? "";
    this.cookie = sc.split(";")[0];
    return this;
  }
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string; headers: Headers }> {
    let attempt = 0;
    let res: { r: Response; text: string };
    for (;;) {
      res = await slot(async () => {
        const r = await fetch(`${API}${path}`, { method, headers: { "content-type": "application/json", cookie: this.cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { r, text: await r.text() };
      });
      // `wrangler dev` (workerd) occasionally recycles the worker on a loaded CI runner and answers 503 "Your worker restarted
      // mid-request". That is a dev-runtime artefact, not an application response; the request is re-sent (bounded, counted, reported).
      if (res.r.status === 503 && /worker restarted mid-request/i.test(res.text) && attempt < 4) { attempt++; devRuntime.restartRetries++; await new Promise((x) => setTimeout(x, 150 * attempt)); continue; }
      break;
    }
    const { r, text } = res;
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  }
  get = (p: string) => this.call("GET", p);
  post = (p: string, b?: unknown) => this.call("POST", p, b ?? {});
}

export const OPERATOR_TOKEN = process.env.OPERATOR_TOKEN ?? "integration-operator-token";

/** Operator-issued code. Tests use this to exercise the production activation path; it is not available to a requester who only knows an e-mail address. */
export async function operatorActivation(email: string, purpose: "activate" | "reset", extra: Record<string, unknown> = {}) {
  const r = await fetch(`${API}/api/operator/activations`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${OPERATOR_TOKEN}` }, body: JSON.stringify({ email, purpose, ...extra }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`operator activation ${r.status} ${text}`);
  return JSON.parse(text) as { activation_token: string; activation_expires_at: string; email: string; purpose: string };
}

export const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const CODES = [{ code: "POSITIVE", description: "" }, { code: "NEGATIVE", description: "" }, { code: "MIXED", description: "" }, { code: "NEUTRAL", description: "" }];

export async function newProject(c: Client, name = "E1 test") {
  const r = await c.post("/api/projects", { name, data_type: "sentence", coding_scheme: CODES });
  if (r.status !== 200) throw new Error(`createProject ${r.status} ${r.text}`);
  return r.json.project_id as string;
}

export async function importFile(c: Client, pid: string, rel: string | Uint8Array, format: string, cfg: Record<string, unknown> = { mode: "row_per_item" }, name = "f." + format) {
  const bytes = typeof rel === "string" ? exampleBytes(rel) : rel;
  const up = await c.post(`/api/projects/${pid}/datasets/upload`, { filename: name, file_format: format, content_base64: b64(bytes) });
  if (up.status !== 200) return { up, cfgRes: null, proc: null };
  const cfgRes = await c.post(`/api/projects/${pid}/datasets/${up.json.dataset_id}/configure`, cfg);
  const proc = await c.post(`/api/projects/${pid}/datasets/${up.json.dataset_id}/process`);
  return { up, cfgRes, proc };
}
