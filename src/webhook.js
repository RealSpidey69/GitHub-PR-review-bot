import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const payload = z.object({
  action: z.string(),
  number: id,
  installation: z.object({ id }),
  repository: z.object({
    id,
    full_name: z
      .string()
      .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/),
  }),
  pull_request: z.object({
    draft: z.boolean(),
    head: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
  }),
});
const actions = new Set([
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
]);

export function validSignature(secret, raw, signature) {
  if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature))
    return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export function reviewJob(raw) {
  const body = JSON.parse(raw.toString("utf8"));
  if (!actions.has(body?.action)) return null;
  const event = payload.parse(body);
  if (event.pull_request.draft) return null;
  const head = event.pull_request.head.sha;
  return {
    key: [event.repository.id, event.number, head].join(":"),
    installation: event.installation.id,
    repository: event.repository.full_name,
    number: event.number,
    head,
  };
}
