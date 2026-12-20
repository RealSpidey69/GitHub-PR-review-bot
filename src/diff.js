import { parse } from "yaml";
import { matchesGlob } from "node:path";
import { z } from "zod";
import { ReviewError } from "./queue.js";

export const categories = ["bug", "test", "style"];
const configSchema = z.strictObject({
  enabled: z.boolean().default(true),
  include: z.array(z.string().min(1).max(180)).max(40).default(["**"]),
  exclude: z
    .array(z.string().min(1).max(180))
    .max(40)
    .default([
      "**/node_modules/**",
      "**/dist/**",
      "**/vendor/**",
      "**/package-lock.json",
    ]),
  categories: z.array(z.enum(categories)).min(1).max(3).default(categories),
  max_files: z.number().int().min(1).max(20).default(8),
  max_file_bytes: z.number().int().min(1).max(1_000_000).default(200_000),
  max_patch_bytes: z.number().int().min(100).max(25_000).default(10_000),
  max_changed_lines: z.number().int().min(1).max(500).default(250),
  max_comments: z.number().int().min(1).max(20).default(8),
});

export function policy(source = "") {
  try {
    return configSchema.parse(
      parse(source, { maxAliasCount: 0, uniqueKeys: true }) ?? {},
    );
  } catch {
    throw new ReviewError("Invalid base-branch .reviewbot.yml");
  }
}

export function eligible(file, rules) {
  return (
    typeof file.filename === "string" &&
    !file.filename.includes("\n") &&
    file.status !== "removed" &&
    typeof file.patch === "string" &&
    Buffer.byteLength(file.patch) <= rules.max_patch_bytes &&
    Number.isSafeInteger(file.changes) &&
    file.changes <= rules.max_changed_lines &&
    rules.include.some((glob) => matchesGlob(file.filename, glob)) &&
    !rules.exclude.some((glob) => matchesGlob(file.filename, glob))
  );
}

export function addedLines(patch) {
  const additions = new Map();
  let hunk;
  for (const row of patch.split("\n")) {
    if (!row && hunk?.old === 0 && hunk?.next === 0) continue;
    if (row.startsWith("@@")) {
      if (hunk && (hunk.old || hunk.next)) return new Map();
      const header = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
      if (!header) return new Map();
      hunk = {
        old: Number(header[1] ?? 1),
        line: Number(header[2]),
        next: Number(header[3] ?? 1),
      };
      if (!Object.values(hunk).every(Number.isSafeInteger)) return new Map();
      continue;
    }
    if (!hunk) return new Map();
    if (row === "\\ No newline at end of file") continue;
    if (row.startsWith("+")) {
      additions.set(hunk.line++, row.slice(1));
      hunk.next--;
    } else if (row.startsWith("-")) hunk.old--;
    else if (row.startsWith(" ")) {
      hunk.old--;
      hunk.next--;
      hunk.line++;
    } else return new Map();
    if (hunk.old < 0 || hunk.next < 0) return new Map();
  }
  return hunk && !hunk.old && !hunk.next ? additions : new Map();
}

const findings = z.object({
  findings: z
    .array(
      z.strictObject({
        file: z.number().int().positive(),
        line: z.number().int().positive(),
        category: z.enum(categories),
        message: z.string().trim().min(1).max(600),
      }),
    )
    .max(50),
});

function plainMarkdown(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "@\u200b")
    .replace(/https?:/gi, "[link] ")
    .replace(/[\\`*_{}[\]()!#|~]/g, "\\$&")
    .replace(/[\r\n]+/g, " ");
}

export function comments(output, files, rules) {
  const parsed = findings.safeParse(output);
  if (!parsed.success)
    throw new ReviewError("Model returned malformed review JSON", true);
  const unique = new Set();
  const result = [];
  for (const finding of parsed.data.findings) {
    const file = files[finding.file - 1];
    const anchor = finding.file + ":" + finding.line;
    if (
      !file?.lines.has(finding.line) ||
      !rules.categories.includes(finding.category) ||
      unique.has(anchor)
    )
      continue;
    unique.add(anchor);
    result.push({
      path: file.path,
      line: finding.line,
      side: "RIGHT",
      body:
        "**" +
        { bug: "Potential bug", test: "Missing test", style: "Style" }[
          finding.category
        ] +
        "** — " +
        plainMarkdown(finding.message),
    });
    if (result.length >= rules.max_comments) break;
  }
  return result;
}
