import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reviewPath = path.join(root, "docs/v4-sponsor-independent-review-request-2026-09-27.md");
const review = await readFile(reviewPath, "utf8");
const section = review.match(/## Source pins for recovery, settlement, and local backup review\n([\s\S]*?)(?=\n## |$)/)?.[1];

if (!section) throw new Error("V4 review source pin section is missing");

const rows = [...section.matchAll(/^\| `([^`]+)` \| `([a-f0-9]{64})` \|$/gm)];
if (rows.length < 30) throw new Error(`V4 review pin table is incomplete: ${rows.length} rows`);

const seen = new Set();
const mismatches = [];
for (const [, relative, expected] of rows) {
  if (seen.has(relative)) throw new Error(`Duplicate V4 review pin: ${relative}`);
  seen.add(relative);
  const sourcePath = /^(?:apps\/engine\/(?:src|test)|apps\/web\/(?:src\/(?:lib|components|app)|scripts|public\/idl)|scripts|review-candidates\/(?:v2-devnet-2026-09-28|v4-devnet-2026-09-27))\/[A-Za-z0-9._/-]+$/.test(relative) ||
    /^tests\/contract-[A-Za-z0-9._-]+\.test\.mjs$/.test(relative);
  const manifestPath = relative === "apps/web/package.json" || relative === "package-lock.json";
  if ((!sourcePath && !manifestPath) || relative.includes("..")) {
    throw new Error(`Unsafe V4 review pin path: ${relative}`);
  }
  const actual = createHash("sha256").update(await readFile(path.join(root, relative))).digest("hex");
  if (actual !== expected) mismatches.push(relative);
}

if (mismatches.length) {
  throw new Error(`V4 review source pins changed; update the review request: ${mismatches.join(", ")}`);
}

console.log(`Verified ${rows.length} V4 review source pins.`);
