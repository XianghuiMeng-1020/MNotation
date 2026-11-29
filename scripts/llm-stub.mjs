// Tiny OpenAI-compatible stub used ONLY by integration tests (never contacts a real provider).
// Behaviour is driven by markers inside the text unit so tests can exercise failure handling:
//   [[BAD]]  -> answers with a label that is not in the codebook
//   [[429]]  -> HTTP 429          [[401]] -> HTTP 401         [[500]] -> HTTP 500
//   [[JUNK]] -> non-JSON body     [[FENCE]] -> valid JSON wrapped in a markdown code fence
//   an Authorization header containing "sk-invalid" -> HTTP 401 (dry run of scripts/live-provider-smoke.mjs)
//   codebook-suggestion prompt -> two STUB_* codes in a code fence ([[NOCODES]] in an excerpt -> prose without codes)
//   otherwise -> {"label": <first allowed label>, "confidence": 0.9, "reasoning": "stub"}
import http from "node:http";

export function startLlmStub(port) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let j = {};
      try { j = JSON.parse(body); } catch { /* ignore */ }
      const user = j.messages?.find((m) => m.role === "user")?.content ?? "";
      const system = j.messages?.find((m) => m.role === "system")?.content ?? "";
      calls.push({ url: req.url, auth: req.headers.authorization ?? null, model: j.model, user, system });
      const allowed = (system.match(/Allowed labels: ([^\n]+)/)?.[1] ?? "").split(",").map((x) => x.trim());
      const reply = (status, payload, raw) => { res.writeHead(status, { "content-type": "application/json" }); res.end(raw ?? JSON.stringify(payload)); };
      if (req.url === "/__calls") return reply(200, calls);
      if ((req.headers.authorization ?? "").includes("sk-invalid")) return reply(401, { error: "invalid api key" });
      if (user.includes("[[429]]")) return reply(429, { error: "rate limited secret-detail" });
      if (user.includes("[[401]]")) return reply(401, { error: "bad key sk-SECRET" });
      if (user.includes("[[500]]")) return reply(500, { error: "boom stack trace" });
      if (user.includes("[[JUNK]]")) return reply(200, null, "<html>not json</html>");
      if (system.includes("propose a concise coding scheme")) {
        const codes = user.includes("[[NOCODES]]") ? "I cannot tell." : "```json\n" + JSON.stringify({ labels: [{ code: "stub praise", description: "stub" }, { code: "STUB_CRITIQUE", description: "stub" }] }) + "\n```";
        return reply(200, { choices: [{ message: { content: codes } }] });
      }
      const content = user.includes("[[BAD]]")
        ? JSON.stringify({ label: "TOTALLY_NEW_CATEGORY", confidence: 0.99 })
        : user.includes("[[FENCE]]")
          ? "```json\n" + JSON.stringify({ label: allowed[1] ?? allowed[0], confidence: 0.7, reasoning: "fenced" }) + "\n```"
          : JSON.stringify({ label: allowed[0], confidence: 0.9, reasoning: "stub" });
      reply(200, { choices: [{ message: { content } }] });
    });
  });
  return new Promise((resolve) => server.listen(port, () => resolve({ server, calls })));
}
