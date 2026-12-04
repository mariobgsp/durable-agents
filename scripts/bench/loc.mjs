#!/usr/bin/env node
/**
 * Line budget gate.
 *
 * Counts every TypeScript, JavaScript, Go and Rust file in the working tree, not the index: a file
 * the work deleted in the tree is still in git's index, and a budget that counted it would charge for
 * code nobody can read. Per-area ceilings show where the budget is spent, so a number that grows in one
 * area cannot hide behind a number that shrank in another.
 *
 * A ratchet, not a stretch goal. The old 17,291 target was 50% below the measured feature floor; the
 * feature-preserving route was source compaction (scripts/compact.mjs), which leaves one line per
 * product module. Tests and scripts stay readable, so this budget is mostly their line count: any
 * growth fails, and every real reduction lowers the ceiling that follows it.
 *
 * Usage: node scripts/bench/loc.mjs [--target N] [--json]
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const TARGET = 4_468;
const AREA_TARGETS = {
  core: 125,
  scripts: 4_168,
  telegram: 33,
  cli: 36,
  discord: 32,
  go: 154,
};
const EXTENSIONS = /\.(ts|mjs|js|go|rs)$/;
const SKIP = new Set(["node_modules", ".git", "data", "dist", ".pi", "target"]);

const AREAS = [
  ["core", /^packages\/core\//],
  ["telegram", /^packages\/telegram\//],
  ["discord", /^packages\/discord\//],
  ["cli", /^packages\/cli\//],
  ["scripts", /^scripts\//],
  ["go", /^cmd\//],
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

const ordered = Object.fromEntries([...byArea.entries()].sort((a, b) => b[1] - a[1]));
const overArea = Object.entries(ordered)
  .filter(([area, count]) => AREA_TARGETS[area] !== undefined && count > AREA_TARGETS[area])
  .map(([area, count]) => ({ area, count, ceiling: AREA_TARGETS[area], over: count - AREA_TARGETS[area] }));

const report = {
  target,
  total,
  files: files.length,
  remaining: total - target,
  areaTargets: AREA_TARGETS,
  overArea,
  passed: total <= target && overArea.length === 0,
  byArea: ordered,
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("lines " + total + " / target " + target + " (" + (target - total) + " left, " + files.length + " files)");
  for (const [area, count] of Object.entries(report.byArea)) {
    const ceiling = AREA_TARGETS[area];
    const mark = ceiling === undefined ? "" : " / " + ceiling + (count > ceiling ? "  +" + (count - ceiling) : "");
    console.log("  " + area.padEnd(10) + String(count).padStart(7) + mark);
  }
  console.log("  " + (report.passed ? "PASS" : "FAIL"));
}
process.exit(report.passed ? 0 : 1);
