// A fake Ollama server: /api/tags, /api/generate, /v1/models, /v1/chat/completions. The model is
// "ready" READY_AFTER seconds after start, unless the EMPTY file exists. Requests go to LOG.
import { createServer } from "node:http";
import { appendFileSync, existsSync } from "node:fs";

export function startOllama({ port, model, readyAfter = 0, emptyFile = "", logFile = "" }) {
  const t0 = Date.now();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (logFile) appendFileSync(logFile, `${req.method} ${req.url} ${body.slice(0, 300)}\n`);
      const ready = (Date.now() - t0) / 1000 >= readyAfter && !(emptyFile && existsSync(emptyFile));
      const json = (o, code = 200) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(o));
      };
      // As the fake tunnel (tests/fake/gcloud.mjs): its Cloud Run service has been deleted.
      if (process.env.FAKE_SERVICE_FILE && !existsSync(process.env.FAKE_SERVICE_FILE)) return json({ error: "service not found" }, 404);
      if (req.url.startsWith("/api/tags")) return json({ models: ready ? [{ name: model }] : [] });
      if (req.url.startsWith("/v1/models")) return json({ object: "list", data: ready ? [{ id: model, object: "model" }] : [] });
      if (req.url.startsWith("/api/generate")) return json({ model, response: "ok", done: true, eval_count: 48, eval_duration: 800000000 });
      if (req.url.startsWith("/v1/chat/completions")) {
        const req2 = JSON.parse(body || "{}");
        const base = { id: "c1", created: Math.floor(Date.now() / 1000), model };
        const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
        if (req2.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "MOCK-REPLY-OK" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
          return res.end("data: [DONE]\n\n");
        }
        return json({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "MOCK-REPLY-OK" }, finish_reason: "stop" }], usage });
      }
      json({ error: "not found" }, 404);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

// Run directly: node ollama.mjs PORT MODEL READY_AFTER  (stays up until killed)
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const [port, model, readyAfter] = process.argv.slice(2);
  await startOllama({ port: Number(port), model, readyAfter: Number(readyAfter || 0) });
}
