import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addedLines, comments, policy } from "../src/diff.js";
import { Queue, leaseMs } from "../src/queue.js";
import { reviewer, githubClient, languageModel } from "../src/review.js";
import { webhookServer } from "../src/server.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const secret = "test-webhook-secret";
const event = {
  action: "opened",
  number: 5,
  installation: { id: 42 },
  repository: { id: 7, full_name: "org/project" },
  pull_request: { draft: false, head: { sha: head } },
};
const job = {
  key: "7:5:" + head,
  installation: 42,
  repository: "org/project",
  number: 5,
  head,
};
const patch = "@@ -8,2 +10,3 @@\n context\n-old\n+new\n+another";
const findings = {
  findings: [
    {
      file: 1,
      line: 11,
      category: "bug",
      message: "Return early when the array is empty. @alice",
    },
    { file: 1, line: 10, category: "style", message: "Context line" },
    { file: 1, line: 18, category: "test", message: "Invented line" },
    { file: 1, line: 11, category: "bug", message: "Duplicate" },
  ],
};

test("signed webhook verifies exact bytes and deduplicates queued jobs", async (t) => {
  const queue = new Queue(":memory:");
  const server = webhookServer({ secret, queue }).listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    queue.close();
  });
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/webhooks/github";
  const signature = (raw) =>
    "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  const send = (raw, sig = signature(raw)) =>
    fetch(url, {
      method: "POST",
      body: raw,
      headers: { "x-github-event": "pull_request", "x-hub-signature-256": sig },
    });
  const raw = JSON.stringify(event);
  assert.equal((await send(raw + " ", signature(raw))).status, 401);
  assert.equal((await send("{")).status, 400);
  assert.deepEqual(
    await (await send(JSON.stringify({ ...event, action: "closed" }))).json(),
    { queued: false },
  );
  assert.deepEqual(await (await send(raw)).json(), { queued: true });
  assert.deepEqual(await (await send(raw)).json(), { queued: false });
  assert.deepEqual(queue.claim().job, job);
  assert.equal(queue.claim(), undefined);
});

test("persistent lease recovery and retry backoff", async () => {
  const folder = await mkdtemp(join(tmpdir(), "review-bot-"));
  let queue;
  try {
    const db = join(folder, "queue.sqlite");
    queue = new Queue(db);
    queue.enqueue(job);
    const original = queue.claim(0);
    queue.close();
    queue = new Queue(db);
    assert.equal(queue.claim(leaseMs - 1), undefined);
    const retry = queue.claim(leaseMs);
    assert.equal(retry.count, 2);
    queue.finish(original);
    queue.fail(retry, "temporary", true, leaseMs);
    assert.equal(queue.claim(leaseMs + 19_999), undefined);
    const recovered = queue.claim(leaseMs + 20_000);
    assert.equal(recovered.count, 3);
    queue.finish(recovered);
    assert.equal(queue.claim(leaseMs * 3), undefined);
  } finally {
    queue?.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("maps multi-hunk right-side lines and rejects truncated hunks", () => {
  assert.deepEqual(
    [
      ...addedLines(
        patch + "\n@@ -40,0 +44 @@\n+final\n\\ No newline at end of file",
      ).keys(),
    ],
    [11, 12, 44],
  );
  assert.equal(addedLines(patch.split("\n").slice(0, -1).join("\n")).size, 0);
  assert.throws(() => policy("max_files: 9999"), /Invalid base-branch/);
  const result = comments(
    findings,
    [{ path: "src/app.js", lines: addedLines(patch) }],
    policy(),
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].line, 11);
  assert.equal(result[0].side, "RIGHT");
  assert(!result[0].body.includes("@alice"));
});

test("reviews current head only, trusts base config, skips oversized files and posts anchored comments", async () => {
  const posted = [];
  const requests = [];
  let changed = false;
  let stale = false;
  let modelCalls = 0;
  const pr = {
    state: "open",
    draft: false,
    head: { sha: head },
    base: { sha: base },
  };
  const github = async (path, { body } = {}) => {
    requests.push(path);
    if (body) {
      posted.push(body);
      return {};
    }
    if (path.endsWith("/pulls/5"))
      return stale ? { ...pr, head: { sha: base } } : pr;
    if (path.includes("/reviews?"))
      return posted.map((review) => ({
        body: review.body,
        user: { type: "Bot", login: "review[bot]" },
      }));
    if (path.includes(".reviewbot.yml?")) {
      assert(path.endsWith(base));
      return {
        type: "file",
        size: 100,
        encoding: "base64",
        content: Buffer.from(
          'include: ["src/**"]\nmax_file_bytes: 500\n',
        ).toString("base64"),
      };
    }
    if (path.includes("/files?"))
      return ["vendor/skip.js", "src/big.js", "src/app.js"].map((filename) => ({
        filename,
        patch,
        status: "modified",
        changes: 3,
        additions: 2,
      }));
    if (path.includes("/contents/"))
      return { type: "file", size: path.includes("big.js") ? 501 : 25 };
    throw Error(path);
  };
  const run = reviewer({
    tokenFor: async (id) => {
      assert.equal(id, 42);
      return "token";
    },
    botLogin: "review[bot]",
    client: () => github,
    model: async (files) => {
      modelCalls++;
      assert.deepEqual(
        files.map((file) => file.path),
        ["src/app.js"],
      );
      stale = changed;
      return findings;
    },
  });
  const signal = new AbortController().signal;
  changed = true;
  await run(job, signal);
  assert.equal(posted.length, 0);
  changed = false;
  stale = false;
  await run(job, signal);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].commit_id, head);
  assert.equal(posted[0].event, "COMMENT");
  assert.equal(posted[0].comments[0].path, "src/app.js");
  assert.equal(posted[0].comments[0].line, 11);
  await run(job, signal);
  assert.equal(modelCalls, 2);
  assert.equal(posted.length, 1);
  assert(requests.every((path) => !path.includes("vendor/skip")));
});

test("HTTP clients send bounded review data to the configured upstreams", async () => {
  const signal = new AbortController().signal;
  const gh = githubClient(
    "installation-token",
    signal,
    async (url, request) => {
      assert.equal(url, "https://api.github.com/repos/org/project/pulls/5");
      assert.equal(request.headers.Authorization, "Bearer installation-token");
      return Response.json({ number: 5 });
    },
  );
  assert.equal((await gh("/repos/org/project/pulls/5")).number, 5);
  const llm = languageModel(
    { url: "https://model.invalid/v1", model: "review-model" },
    async (url, request) => {
      assert.equal(url, "https://model.invalid/v1/chat/completions");
      const messages = JSON.parse(request.body).messages;
      assert(messages[0].content.includes("untrusted"));
      assert.deepEqual(
        JSON.parse(messages[1].content).files[0].added_lines,
        [11, 12],
      );
      return Response.json({
        choices: [{ message: { content: JSON.stringify(findings) } }],
      });
    },
  );
  assert.deepEqual(
    await llm(
      [{ path: "src/app.js", patch, lines: addedLines(patch) }],
      policy(),
      signal,
    ),
    findings,
  );
});
