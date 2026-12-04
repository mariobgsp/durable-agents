#!/usr/bin/env node
/**
 * mem-integrator gate: protocol parity, dedupe, recall and the 100x sync claim.
 *
 * Builds the Go sidecar, drives it over stdio and a unix socket, then runs the
 * in-binary bench (cached path vs the old whole-file read) and fails below 100x.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect } from "node:net";

const ROOT = resolve(import.meta.dirname, "../..");
const GO = process.env.GO ?? [join(homedir(), ".local/go/bin/go"), "go"].find((bin) => bin === "go" || existsSync(bin));
const BIN = join(tmpdir(), "mem-integrator-gate");
execFileSync(GO, ["build", "-trimpath", "-ldflags=-s -w", "-o", BIN, "./cmd/mem-integrator"], { cwd: ROOT, stdio: "inherit" });
const binaryKb = Math.round(statSync(BIN).size / 1024);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const dir = mkdtempSync(join(tmpdir(), "mem-integrator-gate-"));
const file = join(dir, "MEMORY.md");

function stdio(lines) {
  const output = execFileSync(BIN, [], { input: lines.map((line) => JSON.stringify(line)).join("\n") + "\n" });
  return output.toString().trim().split("\n").map((line) => JSON.parse(line));
}

function socket(lines) {
  return new Promise((done, fail) => {
    const path = join(dir, "sock");
    const child = spawn(BIN, ["--socket", path], { stdio: "ignore" });
    const timer = setTimeout(() => { child.kill(); fail(new Error("socket timeout")); }, 3000);
    const finish = () => { clearTimeout(timer); child.kill(); };
    (async () => {
      for (let attempt = 0; attempt < 50 && !existsSync(path); attempt++) await sleep(20);
      const client = connect(path);
      let buffer = "";
      client.setEncoding("utf8");
      client.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.split("\n").length > lines.length) {
          finish();
          done(buffer.trim().split("\n").map((line) => JSON.parse(line)));
        }
      });
      client.on("error", (error) => { finish(); fail(error); });
      client.write(lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    })();
  });
}

try {
  const pong = stdio([{ id: 1, op: "ping" }]);
  assert.deepEqual(pong, [{ id: 1, ok: true, result: "pong" }]);

  const first = stdio([
    { id: 2, op: "sync", file, line: "- alpha needle" },
    { id: 3, op: "sync", file, line: "- alpha needle" },
    { id: 4, op: "sync", file, line: '- beta NEEDLE "quoted" \u00e9' },
  ]);
  assert.equal(first[0].result.appended, true, "first sync appends");
  assert.equal(first[1].result.appended, false, "duplicate sync is a no-op");
  assert.equal(first[2].result.appended, true, "different line appends");
  assert.equal(readFileSync(file, "utf8"), '- alpha needle\n- beta NEEDLE "quoted" \u00e9\n');

  const one = stdio([{ id: 5, op: "recall", file, query: "needle", limit: 1 }]);
  assert.deepEqual(one[0].result.matches, [{ line: 2, text: '- beta NEEDLE "quoted" \u00e9' }]);
  const all = stdio([{ id: 6, op: "recall", file, query: "needle" }]);
  assert.deepEqual(all[0].result.matches.map((hit) => hit.line), [2, 1], "newest first, default limit 5");

  const noLine = join(dir, "no-newline.md");
  writeFileSync(noLine, "- old");
  stdio([{ id: 7, op: "sync", file: noLine, line: "- new" }]);
  assert.equal(readFileSync(noLine, "utf8"), "- old\n- new\n", "a missing final newline is repaired");

  const bad = stdio([{ id: 8, op: "sync", file }, { id: 9, op: "wat" }]);
  assert.equal(bad[0].ok, false);
  assert.match(bad[0].error.message, /sync needs file \+ line/);
  assert.match(bad[1].error.message, /unknown op: wat/);

  const overSocket = await socket([{ id: 10, op: "ping" }, { id: 11, op: "recall", file, query: "alpha" }]);
  assert.equal(overSocket[0].result, "pong");
  assert.equal(overSocket[1].result.matches[0].line, 1);

  const bench = execFileSync(BIN, ["--bench", "--n", "20000"]).toString().trim();
  const speedup = Number(/speedup=([\d.]+)x/.exec(bench)?.[1]);
  assert.ok(speedup >= 100, "sync path must be at least 100x the old path: " + bench);
  assert.match(bench, /gate=100x PASS/);
  const lines = readFileSync(join(ROOT, "cmd/mem-integrator/main.go"), "utf8").split("\n").length - 1;
  assert.ok(lines <= 144, "Go sidecar must stay at or below half the 289-line Rust original");
  assert.ok(!existsSync(join(ROOT, "crates")), "the Rust crate is gone");
  console.log(bench);
  console.log("PASS mem-integrator: protocol, dedupe, recall, socket, " + speedup.toFixed(1) + "x, " + lines + " lines, " + binaryKb + " KB");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
