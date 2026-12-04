import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { open, readFile, stat, statfs, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { type Parsed, flag, flagAll, has, numberFlag, subArgs } from "../args.ts";
import { bytes, duration, fail, json, kvText, paint, print, printError, tableText } from "../output.ts";
import { call, only } from "../harness.ts";
import { DaemonClient, DaemonUnavailable } from "../client.ts";
import { run, runAttached } from "../exec.ts";
import { ask, choose, confirm } from "../prompts.ts";
import { useBotRegistry } from "../bots.ts";
import { createAgent } from "../../../core/src/agent-admin.ts";
import { LEVEL_RANK, type LogLevel } from "../../../core/src/logger.ts";
import { startDaemon } from "../../../core/src/daemon.ts";
import { discordBotsPath, duraHome, logPath, readyPath, telegramBotsPath } from "../../../core/src/paths.ts";
import { models } from "../../../core/src/models.ts";
import { readConfig, validateConfig, type DuraConfig } from "../../../core/src/config.ts";
import { bootFacts } from "./unit.ts";

const BIN = resolve(import.meta.dirname, "../../bin/dura.ts");
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const say = (...lines: string[]): void => print(lines.join("\n"));

type Channels = {
  start(): Promise<void>;
  stop(): Promise<void>;
  status?(): Promise<Record<string, unknown>>;
  methods?: Record<string, (params: Record<string, unknown>, connection: never) => Promise<unknown>>;
  verifyExtra?: () => Promise<import("../../../core/src/verify.ts").Check[]>;
  botLabels?: () => Promise<string[]>;
};

/**
 * Exactly one transport is imported and started. Core never imports either package; this
 * composition point is the only place the two meet, and the config enum is the only switch.
 */
async function loadChannels(parsed: Parsed, config: DuraConfig): Promise<Channels | undefined> {
  if (has(parsed, "no-chat") || has(parsed, "no-telegram")) return undefined;
  if (config.chat.active === "telegram") {
    try {
      return (await import("../../../telegram/src/index.ts")).createTelegramTransport();
    } catch (error) {
      throw new Error("cannot load the Telegram transport: " + String(error));
    }
  }
  if (config.chat.active === "discord") {
    try {
      return (await import("../../../discord/src/index.ts")).createDiscordTransport();
    } catch (error) {
      throw new Error("cannot load the Discord transport: " + String(error));
    }
  }
  throw new Error("chat.active must be telegram or discord (got " + JSON.stringify(config.chat.active) + ")");
}

export async function waitForReady(pid: number, timeoutMs = 30_000): Promise<Record<string, unknown>> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const parsed = JSON.parse(await readFile(readyPath, "utf8")) as Record<string, unknown>;
      if (parsed.pid === pid) return parsed;
    } catch {
      // not ready yet
    }
    await sleep(150);
  }
  throw new Error("the daemon did not become ready within " + timeoutMs + "ms; see the log with: dura logs");
}

function childArgs(parsed: Parsed, foreground: boolean): string[] {
  const args = [BIN, "start", ...(foreground ? ["--foreground"] : [])];
  if (has(parsed, "no-chat") || has(parsed, "no-telegram")) args.push("--no-chat");
  for (const label of flagAll(parsed, "bot")) args.push("--bot", label);
  return args;
}

export async function startDetached(parsed: Parsed): Promise<void> {
  const child = spawn(process.execPath, childArgs(parsed, true), { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  if (!child.pid) fail("could not start the daemon process");
  const ready = await waitForReady(child.pid);
  if (has(parsed, "json")) return json(ready);
  say(paint("green", "daemon started") + " · pid " + child.pid + " · " + duraHome, "socket " + String(ready.socket), "next: dura status");
}

async function runForeground(parsed: Parsed): Promise<void> {
  const config = await readConfig();
  const problems = validateConfig(config);
  if (problems.length > 0) throw new Error("invalid config: " + problems.join("; "));
  const channels = await loadChannels(parsed, config);
  const handle = await startDaemon({ config, console: true, channels, methods: channels?.methods as never, verifyExtra: channels?.verifyExtra, botLabels: channels?.botLabels });
  process.once("SIGINT", () => void handle.stop(0));
  process.once("SIGTERM", () => void handle.stop(0));
  await new Promise<void>(() => undefined);
}

async function runWatch(parsed: Parsed): Promise<void> {
  let child: ReturnType<typeof spawn> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let shuttingDown = false;
  const start = (): void => {
    child = spawn(process.execPath, childArgs(parsed, false), { stdio: "inherit", env: process.env });
  };
  const restart = (): void => {
    if (shuttingDown) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      child?.kill("SIGTERM");
      setTimeout(() => {
        child?.kill("SIGKILL");
        start();
      }, 500);
    }, 400);
  };
  const shutdown = (): void => {
    shuttingDown = true;
    child?.kill("SIGTERM");
    setTimeout(() => process.exit(0), 300);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  start();
  for (const dir of ["../../../core/src", "../../../telegram/src", "../../../discord/src"]) {
    const target = resolve(import.meta.dirname, dir);
    try {
      await stat(target);
      watch(target, { recursive: true }, (_event, name) => {
        if (!name?.endsWith(".ts")) return;
        print(paint("dim", "changed " + name + ", restarting"));
        restart();
      });
    } catch {
      // a package that does not exist yet is not a failure
    }
  }
  await new Promise<void>(() => undefined);
}

export const runStart = only(async ({ parsed }) => {
  if (has(parsed, "watch")) return runWatch(parsed);
  const foreground = has(parsed, "foreground") || (process.stdout.isTTY && !has(parsed, "detach"));
  if (!foreground) return startDetached(parsed);
  try {
    await runForeground(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("already running")) fail(message, 4);
    printError(message);
    process.exit(1);
  }
});

export const runStop = only(async ({ parsed, json: asJson }) => {
  let client: DaemonClient;
  try {
    client = await DaemonClient.connect();
  } catch (error) {
    if (!(error instanceof DaemonUnavailable)) throw error;
    if (asJson) json({ stopped: false, reason: "not running" });
    else print("daemon is not running");
    await unlink(readyPath).catch(() => undefined);
    return;
  }
  try {
    await client.request("shutdown");
    const deadline = Date.now() + 15_000;
    let stopped = false;
    while (Date.now() < deadline) {
      try {
        await DaemonClient.connect(undefined, 400);
      } catch {
        stopped = true;
        break;
      }
      await sleep(150);
    }
    if (!stopped) {
      print(paint("yellow", "the daemon did not stop within 15s"));
      process.exit(1);
    }
    await unlink(readyPath).catch(() => undefined);
    if (asJson) json({ stopped: true });
    else print(paint("green", "daemon stopped"));
  } finally {
    client.close();
  }
});

export const runRestart = only(async ({ parsed }) => {
  await runStop(subArgs());
  await sleep(300);
  // A restart from a script or a service should return to the background form.
  if (has(parsed, "foreground") || has(parsed, "detach")) return runStart(parsed);
  await runStart({ ...parsed, booleans: new Set([...parsed.booleans, "detach"]) });
});

type BotStatus = { label: string; username?: string; ok?: boolean; enabled?: boolean; lastError?: string; gateway?: string; defaultAgent?: string | null };
type Status = {
  pid: number; home: string; uptimeMs: number; node: string;
  memory: { rss: number; heapUsed: number };
  runs: { active: number; queued: number; max: number };
  counts: { agents: number; sessions: number; groups: number };
  model: { provider: string; modelId: string };
  orchestrator: string | null; verifiedAt?: number | null;
  channels?: { platform?: string; bots?: BotStatus[] } | null;
};

export const runStatus = only(async ({ json: asJson }) => {
  let client: DaemonClient;
  try {
    client = await DaemonClient.connect();
  } catch (error) {
    if (!(error instanceof DaemonUnavailable)) throw error;
    const config = await readConfig().catch(() => undefined);
    if (asJson) {
      json({ running: false, home: duraHome, config });
      process.exit(3);
    }
    say(paint("yellow", "daemon is not running"), "home " + duraHome, ...(config ? ["model " + config.models.default.provider + "/" + config.models.default.modelId] : []), "start it with: dura start");
    process.exit(3);
  }
  try {
    const status = await client.request<Status>("status");
    if (asJson) return json({ running: true, ...status });
    const config = await readConfig().catch(() => undefined);
    const platform = status.channels?.platform ?? "none";
    const mismatch = Boolean(config && platform !== "none" && config.chat.active !== platform);
    const bots = status.channels?.bots ?? [];
    const botLine = bots.length === 0 ? "none" : bots.map((bot) => {
      const state = bot.ok === false ? paint("red", "error") : bot.enabled === false ? "disabled" : paint("green", "ok");
      return (bot.username ? "@" + bot.username : bot.label) + " " + state;
    }).join(" · ");
    print(kvText([
      ["daemon", "running · pid " + status.pid + " · uptime " + duration(status.uptimeMs)],
      ["chat", platform + (mismatch ? paint("yellow", " · config says " + config?.chat.active + "; restart") : "")],
      ["home", status.home],
      ["model", status.model.provider + "/" + status.model.modelId],
      ["orchestrator", status.orchestrator ?? paint("yellow", "none")],
      ["agents", String(status.counts.agents) + " · sessions " + status.counts.sessions + " · groups " + status.counts.groups],
      ["runs", status.runs.active + " active · " + status.runs.queued + " queued · max " + status.runs.max],
      ["memory", bytes(status.memory.rss) + " rss · " + bytes(status.memory.heapUsed) + " heap"],
      ["bots", botLine],
      ["verified", status.verifiedAt ? new Date(status.verifiedAt).toLocaleString() : paint("yellow", "not yet (dura verify)")],
    ]));
  } finally {
    client.close();
  }
});

type LogLine = { at?: string; level?: string; event?: string; [key: string]: unknown };

function formatLog(entry: LogLine): string {
  const level = String(entry.level ?? "info");
  const colour = level === "error" ? "red" : level === "warn" ? "yellow" : level === "debug" ? "dim" : "cyan";
  const rest = Object.entries(entry).filter(([key]) => key !== "at" && key !== "level" && key !== "event").map(([key, value]) => key + "=" + (typeof value === "string" ? value : JSON.stringify(value))).join(" ");
  return paint(colour, level.padEnd(5)) + " " + String(entry.event ?? "") + (rest ? " " + rest : "");
}

function parseLog(raw: string): LogLine | undefined {
  try {
    return JSON.parse(raw) as LogLine;
  } catch {
    return undefined;
  }
}

const inLevel = (entry: LogLine, minimum: number): boolean => (LEVEL_RANK[String(entry.level) as LogLevel] ?? LEVEL_RANK.info) >= minimum;

const renderLogs = (entries: LogLine[]): string => entries.map((entry) => String(entry.at ?? "") + " " + formatLog(entry)).join("\n");

export const runLogs = only(async ({ parsed }) => {
  const minimum = LEVEL_RANK[(flag(parsed, "level") ?? "debug") as LogLevel] ?? LEVEL_RANK.debug;
  const since = numberFlag(parsed, "since");
  const sinceAt = since === undefined ? 0 : Date.now() - since * 60_000;
  const count = numberFlag(parsed, "lines") ?? 200;
  let text: string;
  try {
    text = await open(logPath).then(async (handle) => {
      const raw = await handle.readFile("utf8");
      await handle.close();
      return raw;
    });
  } catch {
    return print("no log yet at " + logPath);
  }
  const selected = text.split("\n").filter(Boolean).map(parseLog).filter((entry): entry is LogLine => Boolean(entry))
    .filter((entry) => inLevel(entry, minimum))
    .filter((entry) => {
      if (!sinceAt) return true;
      const at = Date.parse(String(entry.at ?? ""));
      return Number.isFinite(at) && at >= sinceAt;
    })
    .slice(-count);
  if (selected.length > 0) print(renderLogs(selected));
  if (!has(parsed, "follow")) return;
  let offset = (await stat(logPath)).size;
  let polling = true;
  process.once("SIGINT", () => {
    polling = false;
  });
  while (polling) {
    await sleep(500);
    const size = await stat(logPath).then((entry) => entry.size).catch(() => offset);
    if (size <= offset) continue;
    const handle = await open(logPath);
    try {
      const buffer = Buffer.alloc(size - offset);
      await handle.read(buffer, 0, buffer.length, offset);
      offset = size;
      const fresh = buffer.toString("utf8").split("\n").filter(Boolean).map(parseLog).filter((entry): entry is LogLine => Boolean(entry)).filter((entry) => inLevel(entry, minimum));
      if (fresh.length > 0) print(renderLogs(fresh));
    } finally {
      await handle.close();
    }
  }
});

type Snapshot = {
  current: { kind: string; state: { name: string; step?: string; outcome?: unknown; reason?: string }; startedAt: number } | null;
  last: { kind: string; state: { name: string; step?: string; outcome?: unknown; reason?: string }; startedAt: number; endedAt: number | null } | null;
};

export const runUpdate = only(async ({ json: asJson }) => {
  const started = await call<Record<string, unknown>>("system.update");
  if (asJson) print(JSON.stringify(started));
  const startedAt = Date.now();
  for (;;) {
    await sleep(500);
    const snapshot = await call<Snapshot>("system.snapshot");
    const operation = snapshot.current ?? snapshot.last;
    if (!operation) return;
    if (operation.state.name !== "running") {
      if (asJson) json(snapshot);
      else if (operation.state.name === "done") say(paint("green", "update done") + " · " + operation.kind, ...(operation.state.outcome ? [JSON.stringify(operation.state.outcome, null, 2)] : []));
      else {
        print(paint("red", "update " + operation.state.name) + " · " + (operation.state.reason ?? ""));
        process.exit(1);
      }
      return;
    }
    if (!asJson) print(paint("dim", operation.state.step ?? "working") + " · " + duration(Date.now() - startedAt));
    if (Date.now() - startedAt > 20 * 60_000) {
      print(paint("red", "update did not finish within 20 minutes"));
      process.exit(1);
    }
  }
});

type Check = { name: string; ok: boolean; detail: string; required: boolean; ms?: number };
type VerifyResult = { ok: boolean; checks: Check[]; verifiedAt: number | null };

export const runVerify = only(async ({ parsed, json: asJson }) => {
  let client: DaemonClient;
  let startedHere = false;
  try {
    client = await DaemonClient.connect();
  } catch (error) {
    if (!(error instanceof DaemonUnavailable)) throw error;
    if (!has(parsed, "start")) fail("the daemon is not running; start it with dura start, or pass --start", 3);
    await startDetached(parsed);
    startedHere = true;
    client = await DaemonClient.connect();
  }
  let result: VerifyResult;
  try {
    result = await client.request<VerifyResult>("verify.run", { agentPing: !has(parsed, "no-agent-ping") }, 180_000);
  } finally {
    client.close();
  }
  if (asJson) json(result);
  else {
    print([tableText(["check", "result", "detail"], result.checks.map((check) => [check.name, check.ok ? paint("green", "ok") : check.required ? paint("red", "FAIL") : paint("yellow", "warn"), check.detail])), "", result.ok ? paint("green", "connection test passed") : paint("red", "connection test failed")].join("\n"));
  }
  if (startedHere && !has(parsed, "keep-running")) await runStop(subArgs());
  if (!result.ok) process.exit(1);
});

type FleetAgent = {
  id: string; name: string; model: { provider: string; modelId: string }; enabled: boolean;
  status: "working" | "idle" | "disabled"; since: number | null;
  currentThread: { id: string; title: string } | null; threadCount: number;
  links: { inbound: number; outbound: number; active: number };
  schedules: { total: number; nextRunAt?: number; nextName?: string };
  lastActiveAt: number | null;
};
type Fleet = {
  generatedAt: number; timezone: string; agents: FleetAgent[];
  links: { from: string; to: string; kind: string; status: string; createdAt: number }[];
  schedules: { id: string; agentId: string; name: string; cron: string; enabled: boolean; nextRunAt?: number }[];
  totals: { agents: number; working: number; idle: number; disabled: number; activeLinks: number };
};
type TuiStatus = { memory: { rss: number }; runs: { active: number; queued: number; max: number }; channels?: { bots?: { label: string; username?: string; ok?: boolean }[] } };

const ALT_ON = "\u001b[?1049h";
const ALT_OFF = "\u001b[?1049l";
const HIDE = "\u001b[?25l";
const SHOW = "\u001b[?25h";
const HOME = "\u001b[H\u001b[2J";

function clip(value: string, width: number): string {
  return value.length <= width ? value : value.slice(0, Math.max(0, width - 1)) + "…";
}

function renderFleet(fleet: Fleet, status: TuiStatus, width: number): string {
  const bots = status.channels?.bots ?? [];
  const headers = ["", "agent", "bot", "model", "state", "thread", "links", "next"];
  const rows = fleet.agents.map((agent) => {
    const dot = agent.status === "working" ? paint("green", "◉") : agent.status === "disabled" ? paint("dim", "○") : "○";
    const since = agent.status === "working" && agent.since ? " " + duration(Date.now() - agent.since) : "";
    return [
      dot,
      agent.name,
      (agent as FleetAgent & { telegramBot?: string }).telegramBot ?? "-",
      agent.model.provider + "/" + agent.model.modelId,
      agent.status + since,
      agent.currentThread?.title ?? "-",
      agent.links.inbound + "/" + agent.links.outbound,
      agent.schedules.nextRunAt ? new Date(agent.schedules.nextRunAt).toLocaleTimeString() : "-",
    ];
  });
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)));
  const line = (cells: string[]): string => cells.map((cell, column) => clip(cell, Math.max(6, widths[column] ?? 6)).padEnd(Math.max(6, widths[column] ?? 6))).join(" ").slice(0, width);
  const lines = [
    paint("bold", "dura-agents monitor") + "  " + new Date().toLocaleTimeString() + "  runs " + status.runs.active + "/" + status.runs.max + (status.runs.queued ? " +" + status.runs.queued + " queued" : "") + "  rss " + bytes(status.memory.rss),
    paint("dim", "agents " + fleet.totals.agents + " · working " + fleet.totals.working + " · idle " + fleet.totals.idle + " · disabled " + fleet.totals.disabled + " · links " + fleet.totals.activeLinks),
    paint("dim", "bots " + (bots.map((bot) => bot.label + (bot.ok ? "●" : "○")).join(" ") || "none")),
    "",
    paint("dim", line(headers)),
    ...rows.map(line),
    "",
    paint("dim", "Last links:"),
    ...fleet.links.slice(0, 5).map((link) => "  " + link.from + " → " + link.to + " · " + link.kind + " · " + link.status),
    "",
    paint("dim", "q quit · r refresh · a add agent · ? help" + (fleet.timezone ? " · " + fleet.timezone : "")),
  ];
  return HOME + lines.map((entry) => entry + "\n").join("");
}

async function addAgentForm(): Promise<void> {
  const labels = await useBotRegistry();
  if (labels.length === 0) return print("No Telegram bot configured; run dura init step 3 or dura bot add.");
  const name = await ask("Agent name");
  if (!name.trim()) return;
  const bot = await choose("Which Telegram bot?", labels.map((label) => ({ label: "@" + label, value: label })));
  const responsibility = await ask("Responsibility (optional)", "");
  const config = await readConfig({ fresh: true });
  if (!(await confirm("Create " + name + " on " + bot + " with " + config.models.default.provider + "/" + config.models.default.modelId + "?", true))) return;
  print(paint("green", "created") + " " + (await createAgent({ name, telegramBot: bot, responsibility: responsibility || undefined, caller: "tui" })).record.id);
}

export const runMonitor = only(async ({ parsed, json: asJson }) => {
  let client: DaemonClient;
  try {
    client = await DaemonClient.connect();
  } catch (error) {
    if (!(error instanceof DaemonUnavailable)) throw error;
    if (asJson) json({ running: false });
    else print("the daemon is not running; start it with: dura start");
    process.exit(3);
  }
  if (asJson) {
    try {
      json(await client.request("fleet.snapshot"));
    } finally {
      client.close();
    }
    return;
  }
  let fleet = await client.request<Fleet>("fleet.snapshot");
  let status = await client.request<TuiStatus>("status");
  const readOnly = has(parsed, "read-only") || !(await readConfig().then((config) => config.tui.allowCreate).catch(() => true));
  const draw = (): void => {
    stdout.write(renderFleet(fleet, status, stdout.columns ?? 120));
  };
  const off = await client.subscribeFleet<Fleet>((snapshot) => {
    fleet = snapshot;
    draw();
  });
  stdout.write(ALT_ON + HIDE + HOME);
  draw();
  const tick = setInterval(async () => {
    status = (await client.request<TuiStatus>("status").catch(() => status)) as TuiStatus;
    draw();
  }, Math.max(500, numberFlag(parsed, "interval") ?? 1000));
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  const cleanup = (): void => {
    clearInterval(tick);
    void off();
    if (stdin.isRaw) stdin.setRawMode(wasRaw ?? false);
    stdin.pause();
    stdout.write(SHOW + ALT_OFF);
    client.close();
  };
  await new Promise<void>((done) => {
    const onData = (chunk: Buffer): void => {
      const key = chunk.toString("utf8");
      if (key === "q" || key === "\u0003") {
        stdin.off("data", onData);
        cleanup();
        done();
      } else if (key === "r") {
        void client.request<Fleet>("fleet.snapshot").then((snapshot) => {
          fleet = snapshot;
          draw();
        });
      } else if (key === "?" || key === "d") {
        stdout.write(HOME + paint("bold", "Help") + "\n\nq quit · r refresh · a add agent" + (readOnly ? " (disabled by --read-only)" : "") + "\n\nThe fleet view is read-only; the only write is the add-agent form.\n");
      } else if (key === "a" && !readOnly) {
        stdin.off("data", onData);
        stdout.write(SHOW + ALT_OFF);
        stdin.setRawMode(false);
        stdin.pause();
        void addAgentForm().then(() => {
          stdin.setRawMode(true);
          stdin.resume();
          stdout.write(ALT_ON + HIDE + HOME);
          draw();
          stdin.on("data", onData);
        });
      }
    };
    stdin.on("data", onData);
  });
});

type DoctorRow = { check: string; ok: boolean; detail: string };

export const runDoctor = only(async ({ parsed, json: asJson }) => {
  const rows: DoctorRow[] = [];
  const add = (check: string, ok: boolean, detail: string): void => {
    rows.push({ check, ok, detail });
  };
  const [major, minor] = process.versions.node.split(".").map(Number);
  add("node", (major ?? 0) > 22 || ((major ?? 0) === 22 && (minor ?? 0) >= 19), process.version);
  try {
    const info = await stat(duraHome);
    add("home", info.isDirectory(), duraHome + " mode " + (info.mode & 0o777).toString(8));
  } catch {
    add("home", false, duraHome + " does not exist (run dura init)");
  }
  try {
    const config = await readConfig({ fresh: true });
    const configInfo = await stat(duraHome + "/config.json");
    add("config", (configInfo.mode & 0o077) === 0, "parsed · mode " + (configInfo.mode & 0o777).toString(8));
    for (const provider of config.models.registered) {
      const auth = await models.getAuth(provider).catch(() => undefined);
      add("provider " + provider, Boolean(auth), auth ? "credential from " + (auth.source ?? "store") : "no credential");
    }
    add("model", true, config.models.default.provider + "/" + config.models.default.modelId);
    const problems = validateConfig(config);
    add("chat-surface", problems.length === 0, problems.length === 0 ? config.chat.active : problems.join("; "));
    const active = config.chat.active;
    const registryPath = active === "discord" ? discordBotsPath : telegramBotsPath;
    try {
      const raw = JSON.parse(await readFile(registryPath, "utf8")) as { bots?: { label?: string; enabled?: boolean }[] };
      const info = await stat(registryPath);
      add("bots (" + active + ")", (info.mode & 0o077) === 0, (raw.bots ?? []).length + " configured · mode " + (info.mode & 0o777).toString(8));
    } catch {
      add("bots (" + active + ")", false, "no registry yet (run dura init step 3)");
    }
    try {
      const raw = JSON.parse(await readFile(active === "discord" ? telegramBotsPath : discordBotsPath, "utf8")) as { bots?: unknown[] };
      add("inactive-surface", true, (raw.bots ?? []).length + " credentials kept but not started");
    } catch {
      // no inactive credentials
    }
  } catch (error) {
    add("config", false, String(error));
  }
  try {
    const disk = await statfs(duraHome);
    add("disk", disk.bavail > 0, bytes(disk.bavail * disk.bsize) + " free");
  } catch {
    add("disk", false, "cannot stat the home");
  }
  const zram = await run("zramctl", ["--noheadings", "--output", "NAME,ALGORITHM,DISKSIZE", "/dev/zram0"]);
  add("zram", zram.code === 0, zram.code === 0 ? zram.text.replace(/\s+/g, " ") : "no zram device (dura tune)");
  add("swappiness", true, (await run("sysctl", ["-n", "vm.swappiness"])).text || "unavailable");
  try {
    const facts = await bootFacts();
    const missing = [facts.enabled ? null : "unit not enabled", facts.linger ? null : "lingering is off (sudo loginctl enable-linger " + (process.env.USER ?? "") + ")"].filter((entry): entry is string => entry !== null);
    // A checkout with no unit is a valid dev setup. An installed unit that is not enabled, or one that
    // cannot outlive the login session, is a reboot that silently does nothing — what this row catches.
    add("boot", facts.installed ? missing.length === 0 : true, !facts.installed ? "no service installed (dura service install to survive a reboot)" : missing.length === 0 ? "systemd user unit enabled · lingering on" : missing.join(" · "));
  } catch (error) {
    add("boot", false, String(error));
  }
  try {
    const client = await DaemonClient.connect();
    try {
      const status = await client.request<{ memory?: { rss?: number }; channels?: { platform?: string; bots?: { label: string; ok?: boolean; gateway?: string }[] } }>("status");
      add("daemon", true, "running · " + bytes(status.memory?.rss ?? 0) + " rss · " + (status.channels?.platform ?? "no surface"));
      for (const bot of status.channels?.bots ?? []) add("bot " + bot.label, bot.ok !== false, bot.ok === false ? bot.gateway ?? "connection failed" : "connected");
    } finally {
      client.close();
    }
  } catch {
    add("daemon", false, "not running");
  }
  const ok = rows.every((row) => row.ok);
  if (asJson) json({ home: duraHome, checks: rows, ok });
  else print([tableText(["check", "", "detail"], rows.map((row) => [row.check, row.ok ? paint("green", "ok") : paint("red", "FAIL"), row.detail])), ...(has(parsed, "fix-safe") ? [paint("yellow", "fix-safe makes no changes yet; every fix is a separate command")] : [])].join("\n"));
  if (!ok) process.exit(1);
});

export const runBench = only(async ({ parsed, json: asJson }) => {
  const script = resolve(import.meta.dirname, "../../../../scripts/bench/five-agents.mjs");
  const args = [script, ...(asJson ? ["--json"] : []), ...(flag(parsed, "out") ? ["--out", flag(parsed, "out") ?? ""] : [])];
  if (asJson) json({ script, args: args.slice(1) });
  else print("running five-agent benchmark…");
  // runAttached rejects on spawn failure and resolves -1 on signal death;
  // both used to reach process.exit as 255, the old default was 1.
  const code = await runAttached(process.execPath, args).catch(() => 1);
  process.exit(code < 0 ? 1 : code);
});
