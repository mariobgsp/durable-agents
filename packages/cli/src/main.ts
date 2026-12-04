import { type Parsed, has, parseArgs } from "./args.ts";
import { print } from "./output.ts";

/**
 * One table for the whole CLI: the help text, the aliases and the dispatch all come from it.
 *
 * Keeping them apart is how `dura learn` came to be documented with a long help line and still answer
 * "unknown command", and how `group` and `telegram` came to work without being listed at all. A command is
 * one entry, so it cannot be documented without being dispatchable.
 */
type Command = {
  name: string;
  /** Other names that reach the same command. */
  aliases?: readonly string[];
  /** The `dura help` section it is listed under. */
  section: "Setup" | "Configuration" | "Use";
  /** What the command does, starting with a verb: the order is the reading order in `dura help`. */
  summary: string;
  /** Imported when the command is typed: dura start must not load the whole CLI to boot a daemon. */
  load: () => Promise<(parsed: Parsed) => Promise<void>>;
};

const SECTIONS = ["Setup", "Configuration", "Use"] as const;
const NAME_COLUMN = 21;

const COMMANDS: readonly Command[] = [
  { name: "init", section: "Setup", summary: "Guided setup: agents, provider, chat surface, service, connection test", load: async () => (await import("./commands/setup.ts")).runInit },
  { name: "chat", section: "Setup", summary: "Show or switch the active surface: show, use, status", load: async () => (await import("./commands/chat.ts")).runChat },
  { name: "verify", section: "Setup", summary: "Run the connection test against a running daemon", load: async () => (await import("./commands/daemon.ts")).runVerify },
  { name: "start", section: "Setup", summary: "Start the daemon (foreground on a terminal, background otherwise)", load: async () => (await import("./commands/daemon.ts")).runStart },
  { name: "stop", section: "Setup", summary: "Stop the daemon", load: async () => (await import("./commands/daemon.ts")).runStop },
  { name: "restart", section: "Setup", summary: "Stop then start the daemon", load: async () => (await import("./commands/daemon.ts")).runRestart },
  { name: "status", section: "Setup", summary: "Daemon, bots, providers, runs and memory", load: async () => (await import("./commands/daemon.ts")).runStatus },
  { name: "logs", section: "Setup", summary: "Read or follow the daemon log", load: async () => (await import("./commands/daemon.ts")).runLogs },
  { name: "config", section: "Configuration", summary: "get, set, edit or validate config.json", load: async () => (await import("./commands/fleet.ts")).runConfig },
  { name: "bot", section: "Configuration", summary: "Active chat bot registry: add, list, remove, test, default", load: async () => (await import("./commands/chat.ts")).runBot },
  { name: "discord", section: "Configuration", summary: "Discord-specific: whoami, test, invite, threads, mod, commands", load: async () => (await import("./commands/chat.ts")).runDiscord },
  { name: "telegram", section: "Configuration", summary: "Telegram-specific: whoami, test", load: async () => (await import("./commands/chat.ts")).runTelegram },
  { name: "provider", section: "Configuration", summary: "Providers: list, add, models, test, remove, default", load: async () => (await import("./commands/fleet.ts")).runProvider },
  { name: "agent", section: "Configuration", summary: "Agents: list, show, create, set, enable, disable, delete, docs", load: async () => (await import("./commands/fleet.ts")).runAgent },
  { name: "orchestrator", section: "Configuration", summary: "Show, set, create or replace the orchestrator", load: async () => (await import("./commands/fleet.ts")).runOrchestrator },
  { name: "group", section: "Configuration", summary: "Durable groups: list, create, show, mode", load: async () => (await import("./commands/chat.ts")).runGroup },
  { name: "user", section: "Configuration", summary: "Allowlist: list, add, remove, pending, approve, invite", load: async () => (await import("./commands/chat.ts")).runUser },
  { name: "service", section: "Configuration", summary: "Install, remove or inspect the systemd user unit", load: async () => (await import("./commands/unit.ts")).runService },
  { name: "sudo", section: "Configuration", summary: "Privileged maintenance helper: install, uninstall, status", load: async () => (await import("./commands/sudo.ts")).runSudoCommand },
  { name: "tune", section: "Configuration", summary: "Report or apply zram/sysctl tuning", load: async () => (await import("./commands/setup.ts")).runTune },
  { name: "migrate", section: "Configuration", summary: "Copy an older data directory into DURA_HOME", load: async () => (await import("./commands/setup.ts")).runMigrate },
  { name: "mcp", section: "Use", summary: "Global MCP servers: list, add, remove, reload, tools, enable, disable, stop", load: async () => (await import("./commands/chat.ts")).runMcp },
  { name: "thread", section: "Use", summary: "List, prune, restore or purge threads (--purge --vacuum to reclaim space)", load: async () => (await import("./commands/chat.ts")).runThread },
  { name: "monitor", aliases: ["fleet"], section: "Use", summary: "Fleet TUI (read-only, plus an explicit add-agent form)", load: async () => (await import("./commands/daemon.ts")).runMonitor },
  { name: "usage", section: "Use", summary: "Usage report", load: async () => (await import("./commands/fleet.ts")).runUsage },
  { name: "memory", section: "Use", summary: "Agent memory notes", load: async () => (await import("./commands/fleet.ts")).runMemory },
  { name: "learn", section: "Use", summary: "Distill threads into preferences, memory and lessons: learn [thread|prefs|sweep|suggest] [--recent N] [--all]", load: async () => (await import("./commands/fleet.ts")).runLearn },
  { name: "schedule", section: "Use", summary: "Cron schedules", load: async () => (await import("./commands/fleet.ts")).runSchedule },
  { name: "storage", section: "Use", summary: "Size report, cleanup, purge", load: async () => (await import("./commands/fleet.ts")).runStorage },
  { name: "vault", section: "Use", summary: "Secret vault names and values", load: async () => (await import("./commands/fleet.ts")).runVault },
  { name: "doctor", section: "Use", summary: "Diagnostics", load: async () => (await import("./commands/daemon.ts")).runDoctor },
  { name: "update", section: "Use", summary: "Update packages and reload tools", load: async () => (await import("./commands/daemon.ts")).runUpdate },
  { name: "bench", section: "Use", summary: "Five-agent memory benchmark", load: async () => (await import("./commands/daemon.ts")).runBench },
];

function helpText(): string {
  const lines = ["dura-agents CLI", "", "Usage: dura <command> [options]", ""];
  for (const section of SECTIONS) {
    lines.push(section);
    for (const command of COMMANDS.filter((entry) => entry.section === section)) lines.push("  " + command.name.padEnd(NAME_COLUMN) + command.summary);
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
  if (has(parsed, "version")) return print("dura-agents 0.1.0");
  const name = parsed.positional.shift() ?? "help";
  const command = findCommand(name);
  if (name === "help" || name === "--help" || (has(parsed, "help") && name !== "help")) return print(helpText());
  if (!command) {
    print("unknown command: " + name);
    print("");
    print(helpText());
    process.exit(2);
  }
  const run = await command.load();
  await run(parsed);
}
