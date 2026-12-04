import type { BotApi } from "./client.ts";
import type { BotCommand, CommandScope } from "./types.ts";

/**
 * One catalog, both transports: what Telegram is told (scopes, /help, the inline menu, the owner check) and
 * what Discord registers (slash options, owner-only, DMs, the /help sections).
 *
 * Every list below is derived from these entries, so a command that exists in one place and not the other is
 * impossible: adding a command here is the whole change. The two menus order themselves, because they are laid
 * out differently.
 */

/**
 * Who may run a command.
 *
 * `owner-to-change` is the shape /model and /thinking need: anyone in the thread may read the setting, and the
 * write is what the owner check protects. Collapsing it into `owner` would refuse the read, and dropping it
 * would let anyone retune an agent.
 */
export type CommandAccess = "everyone" | "owner" | "owner-to-change";

/** Which Telegram command scopes offer a command. Empty means typed-only: hidden from every menu. */
type Scope = "private" | "group" | "admin";

/** The section Discord's /help prints a command under. */
export type CommandGroup = "threads" | "run" | "data" | "owner" | "setup";

/** A Discord slash option, in Discord's own type numbering. */
export type CommandOption = { type: number; name: string; description: string; required?: boolean; options?: CommandOption[] };

const STRING = 3;
const INTEGER = 4;
const USER = 6;
const CHANNEL = 7;

function opt(type: number, name: string, description: string, required = false): CommandOption {
  return { type, name, description, required };
}

function sub(name: string, description: string, options: CommandOption[]): CommandOption {
  return { type: 1, name, description, options };
}

/** Telegram's share of one command: what its menu, its help and its dispatcher need. */
type TelegramMeta = {
  description: string;
  /** The /help line. No "(owner)" suffix: that is derived from `access`. */
  help: string;
  access?: CommandAccess;
  scopes?: readonly Scope[];
  /** Caption on the inline keyboard. Commands without one stay off /menu. */
  menu?: string;
};

/** Discord's share of one command: what its slash registration and its grouped /help need. */
type DiscordMeta = {
  description: string;
  group: CommandGroup;
  options?: readonly CommandOption[];
  /** Registered with member permissions 0 and also checked by user id in the runtime. */
  ownerOnly?: boolean;
  /** Available in DMs; owner-only commands default to false. */
  dm?: boolean;
};

export type ChatCommand = {
  name: string;
  /** Other names that reach the same handler. Aliases are never offered to Telegram and never listed. */
  aliases?: readonly string[];
  tg?: TelegramMeta;
  dc?: DiscordMeta;
};

/**
 * The command set. A command without `tg` does not exist on Telegram; one without `dc` does not exist on
 * Discord.
 *
 * Telegram resolves the most specific command scope, so an old integration that set all_private_chats commands
 * overrides a fresh default list; syncing therefore clears every scope (and the language variants an older bot
 * may have used) before writing ours.
 */
const CATALOG_LITERAL = [
  { name: "menu", aliases: ["start", "commands"],
    tg: { description: "Open the main menu", help: "/menu — buttons", scopes: ["private", "group", "admin"] },
    dc: { group: "data", description: "Show a compact command menu", dm: true } },
  { name: "new",
    tg: { description: "Start a new thread", help: "/new [title] — new thread", scopes: ["private", "group"], menu: "New thread" },
    dc: { group: "threads", description: "Start a new thread (or a DM thread) and bind a session",
      options: [opt(STRING, "title", "Thread title"), opt(STRING, "agent", "Agent id; defaults to the channel or bot default")], dm: true } },
  { name: "threads",
    tg: { description: "List and switch threads", help: "/threads — list and switch threads", scopes: ["private", "group"], menu: "Threads" },
    dc: { group: "threads", description: "List this agent's threads and link the Discord ones", dm: true } },
  { name: "plan",
    tg: { description: "Ask for a plan before executing", help: "/plan [goal] — ask for a plan before executing", scopes: ["private", "group"], menu: "Plan" },
    dc: { group: "run", description: "Ask the agent to plan without executing", options: [opt(STRING, "goal", "Goal to plan", true)], dm: true } },
  { name: "model",
    tg: { description: "Show or change the model", help: "/model [provider/model] — show or change the model", access: "owner-to-change", scopes: ["private", "group", "admin"], menu: "Model" },
    dc: { group: "run", description: "Show or change the model for this thread", options: [opt(STRING, "model", "provider/model or model id")], dm: true } },
  { name: "thinking",
    tg: { description: "Reasoning effort for one agent or all", help: "/thinking [level|all level] — reasoning effort for one agent or every agent", access: "owner-to-change", scopes: ["private", "group", "admin"] },
    dc: { group: "run", description: "Show or change reasoning effort", options: [opt(STRING, "level", "off, minimal, low, medium, high, xhigh or max")], dm: true } },
  { name: "usage",
    tg: { description: "Usage report", help: "/usage — usage report", scopes: ["private", "group", "admin"], menu: "Usage" },
    dc: { group: "run", description: "Show token and cost usage", dm: true } },
  { name: "agents",
    tg: { description: "Choose an agent", help: "/agents — switch agent", scopes: ["private", "group"], menu: "Agents" },
    dc: { group: "data", description: "List agents and their models", dm: true } },
  { name: "memory",
    tg: { description: "Agent memory notes", help: "/memory [agent] — memory notes", scopes: ["private"], menu: "Memory" },
    dc: { group: "data", description: "Show an agent's memory notes", options: [opt(STRING, "agent", "Agent id")], dm: true } },
  { name: "schedules",
    tg: { description: "Cron schedules", help: "/schedules — cron schedules", scopes: ["private"], menu: "Schedules" },
    dc: { group: "data", description: "List cron schedules", dm: true } },
  { name: "status",
    tg: { description: "Daemon and connection status", help: "/status — daemon and connection", scopes: ["private", "group", "admin"], menu: "Status" },
    dc: { group: "data", description: "Show daemon, bot, gateway and run status", dm: true } },
  { name: "whoami",
    tg: { description: "Your Telegram id and role", help: "/whoami — your id and role", scopes: ["private", "group"] },
    dc: { group: "data", description: "Show your Discord id and role", dm: true } },
  { name: "compact",
    tg: { description: "Compact this thread's context", help: "/compact — compact this thread", access: "owner", scopes: ["private"] },
    dc: { group: "run", description: "Compact this thread's context", dm: true } },
  { name: "learn",
    tg: { description: "Learn from this thread: preferences, memory, lessons", help: "/learn — distill this thread into preferences, memory and lessons", scopes: ["private"] } },
  { name: "stop",
    tg: { description: "Stop the run in this thread only", help: "/stop — stop the run in this thread only, leaving other threads alone", scopes: ["private", "group"], menu: "Stop" },
    dc: { group: "run", description: "Stop the current run and withdraw queued inputs", dm: true } },
  { name: "abort",
    tg: { description: "Abort the current run", help: "/abort — abort the current run", scopes: ["private"], menu: "Abort" },
    dc: { group: "run", description: "Abort the current run", dm: true } },
  { name: "group",
    tg: { description: "Group settings", help: "/group — group settings", access: "owner", scopes: ["private", "group"], menu: "Group" } },
  { name: "help",
    tg: { description: "List commands", help: "/help — this list", scopes: ["private", "group", "admin"], menu: "Help" },
    dc: { group: "data", description: "Show the commands and how threads work", dm: true } },
  { name: "reload",
    tg: { description: "Reload tools and thread state", help: "/reload — reload tools and threads", access: "owner", scopes: ["private", "admin"], menu: "Reload" },
    dc: { group: "owner", description: "Reload tools and rebind agents", ownerOnly: true, dm: false } },
  { name: "restart",
    tg: { description: "Restart the service", help: "/restart — restart the service", access: "owner", scopes: ["private", "admin"], menu: "Restart" },
    dc: { group: "owner", description: "Restart the dura service", ownerOnly: true, dm: false } },
  { name: "orchestrator",
    tg: { description: "Show or choose the orchestrator", help: "/orchestrator — show or choose the orchestrator", access: "owner", scopes: ["private", "admin"] },
    dc: { group: "owner", description: "Show or choose the orchestrator", options: [opt(STRING, "agent", "Agent id")], ownerOnly: true, dm: false } },
  { name: "bots",
    tg: { description: "Bot registry", help: "/bots — bot registry", access: "owner", scopes: ["private", "admin"], menu: "Bots" },
    dc: { group: "owner", description: "List Discord bots, gateway health and default agents", ownerOnly: true, dm: false } },
  { name: "mcp",
    tg: { description: "MCP servers and tools for all agents", help: "/mcp — MCP servers and tools for all agents", access: "owner", scopes: ["private", "admin"], menu: "MCP" },
    dc: { group: "owner", description: "List, add, remove or reload MCP servers", ownerOnly: true, dm: false,
      options: [opt(STRING, "action", "list, add, remove or reload"), opt(STRING, "name", "Server name"), opt(STRING, "command", "Command for add")] } },
  { name: "prune",
    tg: { description: "Remove stale threads", help: "/prune [days] — remove stale threads", access: "owner", scopes: ["private", "admin"], menu: "Prune" },
    dc: { group: "owner", description: "Preview stale threads and offer delete/purge", options: [opt(INTEGER, "days", "Older than N days")], ownerOnly: true, dm: false } },
  { name: "connect",
    tg: { description: "Pair a bot from a token", help: "/connect &lt;agent&gt; &lt;token&gt; — pair a bot from a token, no browser", access: "owner", scopes: ["private", "admin"] },
    dc: { group: "setup", description: "Add a Discord bot from a token (the token message is deleted)", ownerOnly: true, dm: false,
      options: [opt(STRING, "label", "Registry label"), opt(STRING, "token", "Bot token", true), opt(STRING, "agent", "Default agent id for this bot")] } },
  { name: "grant",
    tg: { description: "Full access for this thread", help: "/grant — full access for this thread", access: "owner", scopes: ["private"] } },
  { name: "bind",
    tg: { description: "Bind this group to a thread", help: "/bind &lt;id&gt; — bind this group to a thread", access: "owner", scopes: ["private", "admin"] },
    dc: { group: "threads", description: "Bind this channel or thread to an agent or group", ownerOnly: true, dm: false,
      options: [opt(STRING, "agent", "Agent id"), opt(STRING, "group", "Durable group/room id")] } },
  { name: "settings",
    tg: { description: "Show configuration", help: "/settings — configuration", access: "owner", scopes: ["private"] },
    dc: { group: "owner", description: "Show the active chat configuration", ownerOnly: true, dm: false } },
  { name: "switch",
    tg: { description: "Switch this chat to another thread", help: "/switch &lt;id&gt; — switch this chat to another thread", scopes: [] } },
  { name: "rename",
    tg: { description: "Rename this thread", help: "/rename &lt;title&gt; — rename this thread", scopes: [] },
    dc: { group: "threads", description: "Rename the current thread", options: [opt(STRING, "title", "New title", true)], dm: true } },
  { name: "restart-thread",
    tg: { description: "Restart this thread's run", help: "/restart-thread [note] — restart this thread's run without restarting the service", access: "owner", scopes: [] } },
  { name: "groups",
    tg: { description: "List durable groups", help: "/groups — list durable groups", scopes: [] } },
  { name: "approve",
    tg: { description: "Approve a user who asked for access", help: "/approve &lt;id&gt; — approve a user who asked for access", access: "owner", scopes: [] },
    dc: { group: "owner", description: "Approve a pending user by id", options: [opt(STRING, "user", "Discord user id", true)], ownerOnly: true, dm: false } },
  { name: "archive",
    dc: { group: "threads", description: "Archive the current Discord thread", dm: false } },
  { name: "agent",
    dc: { group: "threads", description: "Move the current thread to another agent", options: [opt(STRING, "agent", "Agent id", true)], dm: true } },
  { name: "unbind",
    dc: { group: "threads", description: "Remove this channel or thread binding", ownerOnly: true, dm: false } },
  { name: "invite",
    dc: { group: "setup", description: "Print the bot invite URL and required permissions", dm: true } },
  { name: "server",
    dc: { group: "setup", description: "Show this guild, channel and thread", ownerOnly: true, dm: false } },
  { name: "ping",
    dc: { group: "data", description: "Check the gateway and REST round-trip", dm: true } },
  { name: "mod",
    dc: { group: "owner", description: "Moderation: timeout, kick, ban, unban, warn, warnings, audit", ownerOnly: true, dm: false,
      options: [
        sub("timeout", "Timeout a member", [opt(USER, "user", "Member to time out", true), opt(INTEGER, "minutes", "Minutes; 0 clears the timeout", true), opt(STRING, "reason", "Audit reason", true)]),
        sub("kick", "Kick a member", [opt(USER, "user", "Member to kick", true), opt(STRING, "reason", "Audit reason", true)]),
        sub("ban", "Ban a member", [opt(USER, "user", "Member to ban", true), opt(STRING, "reason", "Audit reason", true), opt(INTEGER, "delete_days", "Delete this many days of their messages")]),
        sub("unban", "Unban a user", [opt(USER, "user", "User to unban", true), opt(STRING, "reason", "Audit reason", true)]),
        sub("warn", "Record a warning", [opt(USER, "user", "Member to warn", true), opt(STRING, "reason", "Warning reason", true)]),
        sub("warnings", "Show a user's warnings", [opt(USER, "user", "Member", true)]),
        sub("audit", "Set the audit log channel", [opt(CHANNEL, "channel", "Audit channel", true)]),
      ] } },
] as const satisfies readonly ChatCommand[];

/** The catalog as the packages read it: the literal copy above is what makes a mistyped name a compile error. */
export const CATALOG: readonly ChatCommand[] = CATALOG_LITERAL;

/** Every command name in the catalog, so a menu or an order list cannot name one that does not exist. */
export type ChatCommandName = (typeof CATALOG_LITERAL)[number]["name"];

export type TelegramCommand = {
  name: string;
  aliases?: readonly string[];
  description: string;
  help: string;
  access?: CommandAccess;
  scopes?: readonly Scope[];
  menu?: string;
};

/** The Telegram view of the catalog, in the order /help prints it. */
export const TELEGRAM_COMMANDS: readonly TelegramCommand[] = CATALOG.flatMap((entry) =>
  entry.tg === undefined
    ? []
    : [{
        name: entry.name,
        ...(entry.aliases === undefined ? {} : { aliases: entry.aliases }),
        description: entry.tg.description,
        help: entry.tg.help,
        ...(entry.tg.access === undefined ? {} : { access: entry.tg.access }),
        ...(entry.tg.scopes === undefined ? {} : { scopes: entry.tg.scopes }),
        ...(entry.tg.menu === undefined ? {} : { menu: entry.tg.menu }),
      }],
);

export type TelegramCommandName = ChatCommandName;

/**
 * The inline keyboard, two buttons per row. The layout is a design choice and stays here; the captions and the
 * command names come from the catalog, so a button cannot point at a command that no longer exists.
 */
export const MENU_LAYOUT: readonly (readonly TelegramCommandName[])[] = [
  ["agents", "new"],
  ["threads", "plan"],
  ["model", "usage"],
  ["stop", "abort"],
  ["reload", "restart"],
  ["group", "schedules"],
  ["memory", "bots"],
  ["mcp", "prune"],
  ["status", "help"],
];

export type MenuRow = { text: string; data: string };

export function menuRows(): MenuRow[][] {
  return MENU_LAYOUT.map((row) =>
    row.map((name) => {
      const entry = TELEGRAM_COMMANDS.find((candidate) => candidate.name === name);
      if (!entry) throw new Error("menu layout names a command that is not in the catalog: " + name);
      return { text: entry.menu ?? entry.name, data: "cmd:" + name };
    }),
  );
}

/** The command a typed name reaches, following aliases: `/start` and `/commands` are `/menu`. */
export function findCommand(name: string): TelegramCommand | undefined {
  const lowered = name.toLowerCase();
  return TELEGRAM_COMMANDS.find(
    (entry) => entry.name === lowered || (entry.aliases as readonly string[] | undefined)?.includes(lowered) === true,
  );
}

/** The /help body, derived from the catalog: argument hints and the access suffix come from each entry. */
export function helpText(): string {
  const lines = ["<b>Commands</b>"];
  for (const entry of TELEGRAM_COMMANDS) {
    if (!entry.scopes || entry.scopes.length === 0) continue;
    const access = entry.access === "owner" ? " (owner)" : entry.access === "owner-to-change" ? " (owner to change)" : "";
    lines.push(entry.help + access);
  }
  return lines.join("\n");
}

/** The command list for one scope, with the access note Telegram has no field for. */
function offered(scope: Scope): BotCommand[] {
  return TELEGRAM_COMMANDS.filter((entry) => entry.scopes?.includes(scope)).map((entry) => ({
    command: entry.name,
    description: entry.access === "owner" ? entry.description + " (owner)" : entry.description,
  }));
}

export function privateCommands(): BotCommand[] {
  return offered("private");
}

export function groupCommands(): BotCommand[] {
  return offered("group");
}

export function adminCommands(): BotCommand[] {
  return offered("admin");
}

const SCOPES: (CommandScope | undefined)[] = [
  undefined,
  { type: "all_private_chats" },
  { type: "all_group_chats" },
  { type: "all_chat_administrators" },
];

const LANGUAGE_CODES = ["", "en", "id"];

export async function syncBotCommands(api: BotApi): Promise<{ cleared: number; set: number }> {
  // Parallel batches stay under the Bot API's global pace (25 calls/s) while keeping a service restart from
  // waiting tens of seconds before the bot can take messages.
  const deleteJobs = SCOPES.flatMap((scope) =>
    LANGUAGE_CODES.map((language) => api.deleteMyCommands(scope, language || undefined).then(() => 1).catch(() => 0)),
  );
  const cleared = (await Promise.all(deleteJobs)).reduce((total, value) => total + value, 0);

  const plan: { scope: CommandScope | undefined; commands: BotCommand[] }[] = [
    { scope: undefined, commands: privateCommands() },
    { scope: { type: "all_private_chats" }, commands: privateCommands() },
    { scope: { type: "all_group_chats" }, commands: groupCommands() },
    { scope: { type: "all_chat_administrators" }, commands: adminCommands() },
  ];
  const setResults = await Promise.all(
    plan.map((entry) => api.setMyCommands(entry.commands, entry.scope).then(() => 1).catch(() => 0)),
  );
  const set = setResults.reduce((total, value) => total + value, 0);
  await Promise.all([
    api.setCommandsMenuButton().catch(() => false),
    api.setDescription("dura-agents: durable agents, schedules, memory and files over Telegram. Use /menu to begin.").catch(() => false),
    api.setShortDescription("Durable agents over Telegram.").catch(() => false),
  ]);
  return { cleared, set };
}
