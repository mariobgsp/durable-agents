#!/usr/bin/env node
/** Run every E2E scenario. Each scenario owns its daemon and fake Bot API. */
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";

const HERE = import.meta.dirname;
const rawArgs = process.argv.slice(2);
const args = rawArgs.filter((arg) => !arg.startsWith("--"));
const timingJson = rawArgs.includes("--timing-json");
const files = (await readdir(resolve(HERE, "scenarios"))).filter((name) => name.endsWith(".mjs")).toSorted();

let passed = 0;
const failures = [];
const breakdown = [];
for (const file of files) {
  const scenario = (await import(resolve(HERE, "scenarios", file))).default;
  if (!scenario) continue;
  if (args.length > 0 && !args.some((name) => scenario.name.includes(name))) continue;
  const started = Date.now();
  try {
    await scenario.run();
    passed += 1;
    const ms = Date.now() - started;
    console.log("PASS " + scenario.name + " (" + ms + "ms)");
    breakdown.push({ name: scenario.name, ms, pass: true });
  } catch (error) {
    failures.push({ name: scenario.name, error });
    const ms = Date.now() - started;
    console.log("FAIL " + scenario.name + " (" + ms + "ms)");
    console.log("     " + String(error && error.stack ? error.stack : error).split("\n").join("\n     "));
    breakdown.push({ name: scenario.name, ms, pass: false });
  }
}
console.log("\n" + passed + " passed, " + failures.length + " failed");
if (timingJson) {
  // Wall-time breakdown (measurement only): per-scenario Date.now() spans plus totals.
  const totalMs = breakdown.reduce((sum, entry) => sum + entry.ms, 0);
  const slowest = [...breakdown].sort((a, b) => b.ms - a.ms).slice(0, 5);
  console.log(JSON.stringify({ totalMs, scenarios: breakdown.length, slowest, scenariosMs: breakdown }, null, 2));
}
process.exit(failures.length === 0 ? 0 : 1);
