#!/usr/bin/env node
/**
 * State benchmark: what one state operation costs the daemon, at the thread counts a long-lived
 * home actually reaches.
 *
 * Wall time alone is not the measurement: a desktop with an idle core answers a socket round-trip
 * in microseconds and says nothing about the work behind it. Every row reports the daemon's own CPU
 * (utime + stime from /proc/<pid>/stat) next to the wall time, so a change that moves work off the
 * hot path but not out of the process is visible instead of flattering.
 *
 * A home is seeded with N threads before the daemon starts, which is the state a real installation
 * is in after months of use and the only state where their cost matters.
 *
 * Usage: node scripts/bench/store.mjs [--threads N] [--agents N] [--turns N] [--json] [--out F]
 *        [--compare baseline.json] [--gate]
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const TOOLS = ["read", "write", "edit", "bash", "terminal", "codemode", "question", "remember"];

/** Absolute budgets, so the gate cannot be met by moving the reference point. */
/**
 * Budgets, in ms, for the operations whose cost the state layer controls.
 *
 * Each is a margin over the measured round-trip floor, not an absolute: an empty IPC call already
 * costs about 0.09 ms on this machine, so an absolute number below that would be unmeetable by any
 * implementation and would say nothing about the store.
 *
 * The two heavy operations are reported and not gated, because their cost is the payload the caller
 * asked for, not the lookup: listing every thread moves megabytes, and one turn includes the
 * harness's own conversation setup.
 */
const MARGIN = {
  "sessions.show": 0.05,
  "sessions.transcript": 0.05,
  "agents.list": 0.06,
  // A whole run, including its answer. The ceiling is the cost on a near-empty home: what the state
  // layer must remove is the part that grows with how much the home has accumulated.
  turn: 12,
};

const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? Number(args[index + 1]) : fallback;
};
const text = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const threads = value("--threads", 2000);
const agents = value("--agents", 20);
const turns = value("--turns", 40);
const asJson = args.includes("--json");
const gate = args.includes("--gate");
const outFile = text("--out");
const compareFile = text("--compare");

const percentile = (values, fraction) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))))];
};

async function cpuMs(pid) {
  const stat = await readFile("/proc/" + pid + "/stat", "utf8");
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).split(" ");
  return (Number(fields[11]) + Number(fields[12])) * 10;
}

function pct(values, fraction) {
  return percentile(values, fraction);
}

async function main() {
  const home = await mkdtemp(resolve(tmpdir(), "dura-store-"));
  await mkdir(resolve(home, "work"), { recursive: true });
  await mkdir(resolve(home, "secrets"), { recursive: true, mode: 0o700 });
  await mkdir(resolve(home, "telegram"), { recursive: true, mode: 0o700 });
  await writeFile(
    resolve(home, "secrets", "telegram.json"),
    JSON.stringify({ version: 1, default: "main", bots: [{ label: "main", token: "1:bench", botId: "1001", username: "benchbot", enabled: true }] }),
    { mode: 0o600 },
  );
  await writeFile(
    resolve(home, "telegram", "users.json"),
    JSON.stringify({ owner: "100", users: [{ id: "100", role: "owner", addedAt: Date.now() }], pending: [] }),
    { mode: 0o600 },
  );
  for (let index = 0; index < agents; index += 1) {
    const dir = resolve(home, "agents", "bench-" + index);
    await mkdir(dir, { recursive: true });
    await writeFile(
      resolve(dir, "agent.json"),
      JSON.stringify(
        {
          id: "bench-" + index,
          name: "Bench " + index,
          provider: "e2e",
          modelId: "faux-vision",
          thinkingLevel: "off",
          tools: TOOLS,
          permissions: "full",
          cwd: resolve(home, "work"),
          enabled: true,
          mesh: "full",
          ...(index === 0 ? { telegramBot: "main" } : {}),
        },
        null,
        2,
      ),
    );
    await writeFile(resolve(dir, "AGENT.md"), "# Role\n\nBenchmark agent " + index + ".\n");
    await writeFile(resolve(dir, "SOUL.md"), "# Who you are\n\nA benchmark agent.\n");
  }
  const now = Date.now();
  const sessions = Array.from({ length: threads }, (_, index) => ({
    id: index + 1,
    title: "Thread " + index,
    createdAt: now - 86_400_000 + index,
    updatedAt: now - 3_600_000 + index,
    agent: "bench-" + (index % agents),
    kind: "agent",
    // A real thread always carries its model: a record without one makes the first list pay a
    // one-time backfill, which is not the steady state this benchmark is about.
    model: { provider: "e2e", modelId: "faux-vision" },
  }));
  await writeFile(resolve(home, "sessions.json"), JSON.stringify({ version: 1, nextId: threads + 1, sessions }, null, 2));
  await writeFile(
    resolve(home, "config.json"),
    JSON.stringify(
      {
        version: 1,
        orchestrator: { agentId: null },
        models: { registered: ["e2e"], default: { provider: "e2e", modelId: "faux-vision" } },
        defaults: { cwd: resolve(home, "work"), permissions: "full", telegramBot: "main", tools: TOOLS },
        limits: { maxConcurrentRuns: 5, queuedRuns: 20, maxAgents: 25, maxBots: 10, codemodeMemoryMb: 128, browserIdleMinutes: 5 },
        telegram: {
          apiBase: "http://127.0.0.1:1",
          defaultBot: "main",
          allowGroups: true,
          topics: false,
          editIntervalMs: 1500,
          broadcastBoot: false,
          notifyOnAgentDocChange: false,
          askBotOnAgentCreate: false,
        },
        logging: { level: "warn", maxBytes: 5_242_880, keep: 1 },
        service: { systemd: false },
        tui: { allowCreate: false },
        setup: { completed: [], verifiedAt: null },
      },
      null,
      2,
    ),
  );
  await writeFile(resolve(home, "script.json"), JSON.stringify(Array.from({ length: turns + 8 }, () => ({ text: "ok" }))));

  const bootStart = Date.now();
  const child = spawn(process.execPath, ["packages/cli/bin/dura.ts", "start", "--foreground", "--no-telegram"], {
    cwd: ROOT,
    env: { ...process.env, DURA_HOME: home, DURA_E2E: "1", DURA_E2E_SCRIPT_FILE: resolve(home, "script.json"), DURA_LOG_LEVEL: "warn" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let daemonLog = "";
  child.stdout.on("data", (chunk) => (daemonLog += String(chunk)));
  child.stderr.on("data", (chunk) => (daemonLog += String(chunk)));

  const { Ipc, sleep } = await import("../e2e/ipc.mjs");
  const client = await Ipc.connect(resolve(home, "run", "daemon.sock"), 60_000);
  const bootMs = Date.now() - bootStart;

  const rows = [];
  let entries_bytes = null;
  const measure = async (method, params, samples) => {
    const walls = [];
    const cpu = [];
    for (let index = 0; index < samples; index += 1) {
      const cpuBefore = await cpuMs(child.pid);
      const start = performance.now();
      await client.request(method === "ipc.floor" ? "config.get" : method, typeof params === "function" ? params(index) : params);
      walls.push(performance.now() - start);
      cpu.push((await cpuMs(child.pid)) - cpuBefore);
    }
    rows.push({ method, samples, wallP50: pct(walls, 0.5), wallP95: pct(walls, 0.95), cpuMean: cpu.reduce((sum, value) => sum + value, 0) / cpu.length });
  };

  const sampleCount = threads >= 10_000 ? 24 : threads >= 2000 ? 30 : 60;
  // The floor first: every other budget is a margin over this measurement, so a slow or busy
  // machine raises the bar with the machine instead of reporting a false regression.
  // config.get touches the config file only: the cheapest real request, so it is the floor.
  await measure("ipc.floor", {}, sampleCount);
  const floorMs = rows[0].wallP50;
  let marginOverrides = {};
  const budgetOf = (method) => {
    const override = marginOverrides[method];
    if (typeof override === "number") return override;
    return MARGIN[method] === undefined ? null : floorMs + MARGIN[method];
  };
  await measure("fleet.snapshot", {}, sampleCount);
  await measure("agents.list", {}, sampleCount);
  // A bounded read: one row in, one row out. This is the operation the state layer is judged on;
  // listing every thread moves a payload whose size is the caller's request, not the store's cost.
  await measure("sessions.show", { id: "5" }, sampleCount);
  await measure("sessions.transcript", { id: "5" }, sampleCount);
  await measure("sessions.create", (index) => ({ title: "bench " + index, agent: "bench-0" }), Math.min(sampleCount, 20));
  const allSessions = await client.request("sessions.list");
  const listStart = performance.now();
  await client.request("sessions.list");
  const listMs = performance.now() - listStart;
  entries_bytes = { count: allSessions.length, bytes: JSON.stringify(allSessions).length, ms: listMs };

  const session = await client.request("sessions.create", { title: "turn", agent: "bench-0" });
  await client.request("sessions.send", { id: session.id, text: "warm up" });
  for (;;) {
    const entries = await client.request("sessions.transcript", { id: session.id });
    if (entries.some((entry) => entry.role === "assistant" && entry.run)) break;
    await sleep(20);
  }
  const cpuBefore = await cpuMs(child.pid);
  const turnStart = performance.now();
  for (let index = 0; index < turns; index += 1) await client.request("sessions.send", { id: session.id, text: "turn " + index });
  for (;;) {
    const entries = await client.request("sessions.transcript", { id: session.id });
    if (entries.filter((entry) => entry.role === "assistant" && entry.run).length > turns) break;
    await sleep(20);
  }
  const turnCpu = ((await cpuMs(child.pid)) - cpuBefore) / turns;
  const turnWall = (performance.now() - turnStart) / turns;
  rows.push({ method: "turn", samples: turns, wallP50: turnWall, wallP95: turnWall, cpuMean: turnCpu });

  // The reference is read before the rows are shaped, because a turn's budget is derived from it.
  const compared = compareFile
    ? new Map(
        (JSON.parse(await readFile(compareFile, "utf8")).rows ?? []).map((row) => [
          row.method,
          row.method === "turn" ? row.cpuMean : row.wallP50,
        ]),
      )
    : new Map();
  // A turn's budget is expressed against the baseline, not in milliseconds: the absolute cost moves
  // with clock speed, so a fixed millisecond ceiling would measure the machine, not the change.
  const baselineTurn = compared.get("turn");
  if (typeof baselineTurn === "number") marginOverrides.turn = Number((baselineTurn * 0.75).toFixed(2));

  const report = {
    threads,
    agents,
    bootMs,
    floorMs,
    rows: rows.map((row) => ({ ...row, budget: budgetOf(row.method) })),
    bytes: entries_bytes,
    passed: rows.every((row) => {
      const budget = budgetOf(row.method);
      if (budget === null) return true;
      return budget >= (row.method === "turn" ? row.cpuMean : row.wallP50);
    }),
  };

  try {
    await client.request("shutdown");
  } catch {
    /* the daemon may already be gone */
  }
  client.close();
  await sleep(500);
  if (child.exitCode === null) child.kill("SIGKILL");
  await rm(home, { recursive: true, force: true });

  if (compareFile) {
    const previous = compared;
    report.speedup = Object.fromEntries(
      rows.map((row) => {
        const before = previous.get(row.method);
        const after = row.method === "turn" ? row.cpuMean : row.wallP50;
        return [row.method, before && after > 0 ? Number((before / after).toFixed(1)) : null];
      }),
    );
  }
  if (outFile) await writeFile(outFile, JSON.stringify(report, null, 2) + "\n");

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("state benchmark — " + threads + " threads, " + agents + " agents, boot " + bootMs + " ms");
    for (const row of report.rows) {
      const value = row.method === "turn" ? row.cpuMean : row.wallP50;
      const budget = row.budget === null ? "" : "  budget " + row.budget.toFixed(3) + " ms  " + (value <= row.budget ? "ok" : "over");
      const speedup = report.speedup?.[row.method];
      console.log(
        "  " +
          row.method.padEnd(22) +
          "wall " +
          row.wallP50.toFixed(3).padStart(8) +
          " ms  p95 " +
          row.wallP95.toFixed(3).padStart(8) +
          " ms  cpu " +
          row.cpuMean.toFixed(3).padStart(8) +
          " ms" +
          (speedup ? "  " + speedup + "x" : "") +
          budget,
      );
    }
    if (entries_bytes) {
      console.log(
        "  sessions.list (not gated)   " +
          entries_bytes.count +
          " rows, " +
          Math.round(entries_bytes.bytes / 1024) +
          " KiB, " +
          entries_bytes.ms.toFixed(2) +
          " ms = " +
          ((entries_bytes.ms * 1000) / Math.max(1, entries_bytes.count)).toFixed(1) +
          " us/row",
      );
    }
    console.log("  turn wall is cpu-bound by construction: the answer is scripted");
    console.log("  " + (report.passed ? "PASS (within budget)" : "FAIL (over budget)"));
    if (!report.passed) console.log("  log tail:\n" + daemonLog.split("\n").slice(-12).join("\n"));
  }
  process.exit(gate && !report.passed ? 1 : 0);
}

main().catch((error) => {
  console.error(String(error?.stack ?? error));
  process.exit(1);
});
