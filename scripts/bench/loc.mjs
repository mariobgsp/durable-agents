#!/usr/bin/env node
/**
 * Line budget gate.
 *
 * Counts every TypeScript, JavaScript and Rust file in the working tree, not the index: a file the
 * work deleted in the tree is still in git's index, and a budget that counted it would charge for
 * code nobody can read. Per-area totals show where the budget is spent, so a number that grows in one
 * area cannot hide behind a number that shrank in another.
 *
 * Usage: node scripts/bench/loc.mjs [--target N] [--json]
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const TARGET = 17_291;
const EXTENSIONS = /\.(ts|mjs|js|rs)$/;
const SKIP = new Set(["node_modules", ".git", "data", "dist", ".pi", "target"]);

const AREAS = [
  ["core", /^packages\/core\//],
  ["telegram", /^packages\/telegram\//],
  ["discord", /^packages\/discord\//],
  ["cli", /^packages\/cli\//],
  ["scripts", /^scripts\//],
  ["crates", /^crates\//],
  ["deploy", /^deploy\//],
  ["root", /^[^/]+$/],
];

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const targetIndex = args.indexOf("--target");
const target = targetIndex >= 0 ? Number(args[targetIndex + 1]) : TARGET;

function walk(directory, out = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (EXTENSIONS.test(entry.name)) out.push(path);
  }
  return out;
}

const files = walk(".").map((path) => path.replace(/^\.\//, ""));
const byArea = new Map();
let total = 0;
for (const path of files) {
  const lines = readFileSync(path, "utf8").split("\n").length - 1;
  total += lines;
  const area = AREAS.find(([, pattern]) => pattern.test(path))?.[0] ?? "other";
  byArea.set(area, (byArea.get(area) ?? 0) + lines);
}

const report = {
  target,
  total,
  files: files.length,
  remaining: total - target,
  passed: total <= target,
  byArea: Object.fromEntries([...byArea.entries()].sort((a, b) => b[1] - a[1])),
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("lines " + total + " / target " + target + " (" + (total - target) + " to go, " + files.length + " files)");
  for (const [area, count] of Object.entries(report.byArea)) console.log("  " + area.padEnd(10) + String(count).padStart(7));
  console.log("  " + (report.passed ? "PASS" : "FAIL"));
}
process.exit(report.passed ? 0 : 1);
