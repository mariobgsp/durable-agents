import { type Parsed, has, parseArgs } from "./args.ts";
import { print } from "./output.ts";

/**
 * One table for the whole CLI: the help text, the aliases and the dispatch all come from it.
 *
 * Keeping them apart is how `dura learn` came to be documented with a long help line and still answer
 * "unknown command", and how `group` and `telegram` came to work without being listed at all. A command is
 * one entry, so it cannot be documented without being dispatchable.
 */
type CommandSpec = {
  name: string;
  /** Other names that reach the same command. */
  aliases?: readonly string[];
  /** The `dura help` section it is listed under. */
  section: "Setup" | "Configuration" | "Use";
  /** What the command does, starting with a verb: the order is the reading order in `dura help`. */
  summary: string;
  /** Module under ./commands/ (without extension) and the exported run function. */
  module: string;
  entry: string;
};

type Command = CommandSpec & {
  run: (parsed: Parsed) => Promise<void>;
};

/**
 * Static specifiers, one per command module: the table above stays the single
 * source of dispatch, but bundlers and analysis can see every module without
 * running the code. A variable template string (`./commands/${name}.ts`) hid
 * them all.
 */
const LOADERS: Record<string, () => Promise<Record<string, unknown>>> = {
  init: () => import("./commands/init.ts"),
  chat: () => import("./commands/chat.ts"),
  verify: () => import("./commands/verify.ts"),
  start: () => import("./commands/start.ts"),
  stop: () => import("./commands/stop.ts"),
  restart: () => import("./commands/restart.ts"),
  status: () => import("./commands/status.ts"),
  logs: () => import("./commands/logs.ts"),
  config: () => import("./commands/config.ts"),
  bot: () => import("./commands/bot.ts"),
  discord: () => import("./commands/discord.ts"),
  telegram: () => import("./commands/telegram.ts"),
  provider: () => import("./commands/provider.ts"),
  agent: () => import("./commands/agent.ts"),
  orchestrator: () => import("./commands/orchestrator.ts"),
  group: () => import("./commands/group.ts"),
  user: () => import("./commands/user.ts"),
  service: () => import("./commands/service.ts"),
  sudo: () => import("./commands/sudo.ts"),
  tune: () => import("./commands/tune.ts"),
  migrate: () => import("./commands/migrate.ts"),
  mcp: () => import("./commands/mcp.ts"),
  thread: () => import("./commands/thread.ts"),
  monitor: () => import("./commands/monitor.ts"),
  usage: () => import("./commands/usage.ts"),
  memory: () => import("./commands/memory.ts"),
  learn: () => import("./commands/learn.ts"),
  schedule: () => import("./commands/schedule.ts"),
  storage: () => import("./commands/storage.ts"),
  vault: () => import("./commands/vault.ts"),
  doctor: () => import("./commands/doctor.ts"),
  update: () => import("./commands/update.ts"),
  bench: () => import("./commands/bench.ts"),
};

/** The single dispatch every command goes through: one static import, no per-command lambda. */
async function dispatch(spec: CommandSpec, parsed: Parsed): Promise<void> {
  const load = LOADERS[spec.module];
  if (!load) throw new Error("unknown command module: " + spec.module);
  const mod = await load();
  const run = mod[spec.entry] as ((parsed: Parsed) => Promise<void>) | undefined;
  if (!run) throw new Error("unknown command entry: " + spec.module + "#" + spec.entry);
  await run(parsed);
}

/** One line per command, in `dura help` order: name, section, summary, module, entry, aliases. */
const SPECS: readonly CommandSpec[] = [
  { name: "init", section: "Setup", summary: "Guided setup: agents, provider, chat surface, service, connection test", module: "init", entry: "runInit" },
  { name: "chat", section: "Setup", summary: "Show or switch the active surface: show, use, status", module: "chat", entry: "runChat" },
  { name: "verify", section: "Setup", summary: "Run the connection test against a running daemon", module: "verify", entry: "runVerify" },
  { name: "start", section: "Setup", summary: "Start the daemon (foreground on a terminal, background otherwise)", module: "start", entry: "runStart" },
  { name: "stop", section: "Setup", summary: "Stop the daemon", module: "stop", entry: "runStop" },
  { name: "restart", section: "Setup", summary: "Stop then start the daemon", module: "restart", entry: "runRestart" },
  { name: "status", section: "Setup", summary: "Daemon, bots, providers, runs and memory", module: "status", entry: "runStatus" },
  { name: "logs", section: "Setup", summary: "Read or follow the daemon log", module: "logs", entry: "runLogs" },
  { name: "config", section: "Configuration", summary: "get, set, edit or validate config.json", module: "config", entry: "runConfig" },
  { name: "bot", section: "Configuration", summary: "Active chat bot registry: add, list, remove, test, default", module: "bot", entry: "runBot" },
  { name: "discord", section: "Configuration", summary: "Discord-specific: whoami, test, invite, threads, mod, commands", module: "discord", entry: "runDiscord" },
  { name: "telegram", section: "Configuration", summary: "Telegram-specific: whoami, test", module: "telegram", entry: "runTelegram" },
  { name: "provider", section: "Configuration", summary: "Providers: list, add, models, test, remove, default", module: "provider", entry: "runProvider" },
  { name: "agent", section: "Configuration", summary: "Agents: list, show, create, set, enable, disable, delete, docs", module: "agent", entry: "runAgent" },
  { name: "orchestrator", section: "Configuration", summary: "Show, set, create or replace the orchestrator", module: "orchestrator", entry: "runOrchestrator" },
  { name: "group", section: "Configuration", summary: "Durable groups: list, create, show, mode", module: "group", entry: "runGroup" },
  { name: "user", section: "Configuration", summary: "Allowlist: list, add, remove, pending, approve, invite", module: "user", entry: "runUser" },
  { name: "service", section: "Configuration", summary: "Install, remove or inspect the systemd user unit", module: "service", entry: "runService" },
  { name: "sudo", section: "Configuration", summary: "Privileged maintenance helper: install, uninstall, status", module: "sudo", entry: "runSudoCommand" },
  { name: "tune", section: "Configuration", summary: "Report or apply zram/sysctl tuning", module: "tune", entry: "runTune" },
  { name: "migrate", section: "Configuration", summary: "Copy an older data directory into DURA_HOME", module: "migrate", entry: "runMigrate" },
  { name: "mcp", section: "Use", summary: "Global MCP servers: list, add, remove, reload, tools, enable, disable, stop", module: "mcp", entry: "runMcp" },
  { name: "thread", section: "Use", summary: "List, prune, restore or purge threads (--purge --vacuum to reclaim space)", module: "thread", entry: "runThread" },
  { name: "monitor", aliases: ["fleet"], section: "Use", summary: "Fleet TUI (read-only, plus an explicit add-agent form)", module: "monitor", entry: "runMonitor" },
  { name: "usage", section: "Use", summary: "Usage report", module: "usage", entry: "runUsage" },
  { name: "memory", section: "Use", summary: "Agent memory notes", module: "memory", entry: "runMemory" },
  { name: "learn", section: "Use", summary: "Distill threads into preferences, memory and lessons: learn [thread|prefs|sweep|suggest] [--recent N] [--all]", module: "learn", entry: "runLearn" },
  { name: "schedule", section: "Use", summary: "Cron schedules", module: "schedule", entry: "runSchedule" },
  { name: "storage", section: "Use", summary: "Size report, cleanup, purge", module: "storage", entry: "runStorage" },
  { name: "vault", section: "Use", summary: "Secret vault names and values", module: "vault", entry: "runVault" },
  { name: "doctor", section: "Use", summary: "Diagnostics", module: "doctor", entry: "runDoctor" },
  { name: "update", section: "Use", summary: "Update packages and reload tools", module: "update", entry: "runUpdate" },
  { name: "bench", section: "Use", summary: "Five-agent memory benchmark", module: "bench", entry: "runBench" },
];

const COMMANDS: readonly Command[] = SPECS.map((spec) => ({ ...spec, run: (parsed) => dispatch(spec, parsed) }));

const SECTIONS = ["Setup", "Configuration", "Use"] as const;
const NAME_COLUMN = 21;

function helpText(): string {
  const lines = ["dura-agents CLI", "", "Usage: dura <command> [options]", ""];
  for (const section of SECTIONS) {
    lines.push(section);
    for (const command of COMMANDS.filter((entry) => entry.section === section)) {
      lines.push("  " + command.name.padEnd(NAME_COLUMN) + command.summary);
    }
    lines.push("");
  }
  lines.push("Global: --json, --help, --version, --home <path>");
  return lines.join("\n");
}

/** The entry a typed name reaches, following aliases. */
function findCommand(name: string): Command | undefined {
  const lowered = name.toLowerCase();
  return COMMANDS.find((entry) => entry.name === lowered || entry.aliases?.includes(lowered) === true);
}

export async function main(argv: readonly string[]): Promise<void> {
  const parsed = parseArgs(argv);
  if (has(parsed, "version")) {
    print("dura-agents 0.1.0");
    return;
  }
  const name = parsed.positional.shift() ?? "help";
  const command = findCommand(name);

  if (name === "help" || name === "--help" || (has(parsed, "help") && name !== "help")) {
    print(helpText());
    return;
  }
  if (!command) {
    print("unknown command: " + name);
    print("");
    print(helpText());
    process.exit(2);
  }
  await command.run(parsed);
}
