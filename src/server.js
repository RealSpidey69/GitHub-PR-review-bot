import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { Queue, worker } from "./queue.js";
import { reviewJob, validSignature } from "./webhook.js";
import { installationAuth, languageModel, reviewer } from "./review.js";

const bodyLimit = 2 * 1024 * 1024;

async function body(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= bodyLimit) chunks.push(chunk);
  }
  return size <= bodyLimit ? Buffer.concat(chunks) : null;
}

export function webhookServer({ secret, queue }) {
  return createServer({ requestTimeout: 15_000 }, async (request, response) => {
    const send = (code, data) =>
      response
        .writeHead(code, { "Content-Type": "application/json" })
        .end(JSON.stringify(data));
    if (request.method === "GET" && request.url === "/healthz")
      return send(200, { ok: true });
    if (request.method !== "POST" || request.url !== "/webhooks/github")
      return send(404, { error: "Unknown endpoint" });
    try {
      const raw = await body(request);
      if (!raw) return send(413, { error: "Payload too large" });
      if (!validSignature(secret, raw, request.headers["x-hub-signature-256"]))
        return send(401, { error: "Invalid signature" });
      if (request.headers["x-github-event"] !== "pull_request")
        return send(202, { queued: false });
      let job;
      try {
        job = reviewJob(raw);
      } catch {
        return send(400, { error: "Invalid pull request payload" });
      }
      const queued = job ? queue.enqueue(job) : false;
      return send(202, { queued });
    } catch {
      return send(503, { error: "Queue unavailable" });
    }
  });
}

if (import.meta.main) {
  function setting(name) {
    const value = process.env[name];
    if (!value) throw Error("Set " + name);
    return value;
  }
  const secret = setting("GITHUB_WEBHOOK_SECRET");
  const appId = setting("GITHUB_APP_ID");
  const privateKey = readFileSync(setting("GITHUB_PRIVATE_KEY_FILE"), "utf8");
  const botLogin = setting("GITHUB_BOT_LOGIN");
  const model = languageModel({
    url: process.env.LLM_BASE_URL || "https://api.openai.com/v1",
    apiKey: process.env.LLM_API_KEY,
    model: setting("LLM_MODEL"),
  });
  const filename = process.env.DB_PATH || "data/reviews.sqlite";
  mkdirSync(dirname(filename), { recursive: true });
  const queue = new Queue(filename);
  const server = webhookServer({ secret, queue });
  const stop = new AbortController();
  const serverClosed = new Promise((resolve) => server.once("close", resolve));
  const running = worker(
    queue,
    reviewer({
      tokenFor: installationAuth(appId, privateKey),
      model,
      botLogin,
    }),
    stop.signal,
  );
  const shutdown = () => {
    stop.abort();
    server.close();
  };
  running.catch(() => {
    console.error("Queue worker stopped unexpectedly");
    process.exitCode = 1;
    shutdown();
  });
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, shutdown);
  server.listen(
    Number(process.env.PORT || 3700),
    process.env.HOST || "127.0.0.1",
    () => console.log("Review bot listening"),
  );
  await serverClosed;
  await running.catch(() => {});
  queue.close();
}
