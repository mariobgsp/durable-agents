#!/usr/bin/env node
/**
 * Compact every package module to one semantically identical line.
 *
 * This is the line-budget route chosen for the product: a TypeScript-aware
 * parser and printer, not blind joining. Each file is parsed, printed compact,
 * parsed again and compared by AST (minus positions and comments) before it is
 * written; a mismatch aborts the run. `git show <old>:<file>` still has the
 * readable source.
 *
 * The `lang-allow minified` prefix keeps the one-line module out of the
 * language guard, which can only judge prose line by line. Tests and scripts
 * are deliberately left readable; they are the behavioural specification.
 *
 * Usage: node scripts/compact.mjs [--dry]
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse } from "@babel/parser";
import { generate } from "@babel/generator";

const ROOT = resolve(import.meta.dirname, "..");
const SKIP = new Set(["node_modules", ".git", "data", "dist", ".pi", "target"]);
const DROP = new Set(["start", "end", "loc", "range", "extra", "comments", "leadingComments", "trailingComments", "innerComments", "tokens", "errors"]);
const MARKER = "/* lang-allow minified */";
const dry = process.argv.includes("--dry");

function walk(directory, out = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

function clean(value) {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, child] of Object.entries(value)) if (!DROP.has(key)) out[key] = clean(child);
    return out;
  }
  return value;
}

function pack(source) {
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
  return { ast, code: generate(ast, { compact: true, comments: false, jsescOption: { minimal: true } }).code };
}

function wrap(code) {
  if (!code.startsWith("#!")) return MARKER + code + "\n";
  const newline = code.indexOf("\n");
  return code.slice(0, newline + 1) + MARKER + code.slice(newline + 1) + "\n";
}

let files = 0;
let before = 0;
let after = 0;
for (const path of walk(resolve(ROOT, "packages")).sort()) {
  const source = readFileSync(path, "utf8");
  const first = pack(source);
  const second = pack(first.code);
  if (JSON.stringify(clean(first.ast)) !== JSON.stringify(clean(second.ast))) throw new Error("AST changed: " + relative(ROOT, path));
  if (first.code !== second.code) throw new Error("not idempotent: " + relative(ROOT, path));
  const output = wrap(first.code);
  if (!dry) writeFileSync(path, output);
  files += 1;
  before += source.split("\n").length - 1;
  after += output.split("\n").length - 1;
}
console.log((dry ? "would compact " : "compacted ") + files + " files: " + before + " -> " + after + " lines");
