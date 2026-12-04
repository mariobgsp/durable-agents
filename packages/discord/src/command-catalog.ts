import { errorFields, log } from "../../core/src/logger.ts";
import { CATALOG, type ChatCommandName, type CommandGroup, type CommandOption } from "../../telegram/src/command-catalog.ts";
import type { DiscordApi } from "./client.ts";
import type { DiscordApplicationCommand } from "./types.ts";

/**
 * Discord's view of the shared command catalog: the same table Telegram reads, with the metadata Discord's
 * registration and its grouped /help need.
 *
 * The order is Discord's own — its menu lists threads before runs, and its /help prints those sections in
 * turn — so the names are listed once here rather than inherited from Telegram's help order.
 */
export type { CommandGroup };

export type DiscordCommandSpec = {
  name: ChatCommandName;
  description: string;
  /** The /help section this command is listed under. */
  group: CommandGroup;
  options?: readonly CommandOption[];
  /** Registered with member permissions 0 and also checked by user id in the runtime. */
  ownerOnly?: boolean;
  /** Available in DMs; owner-only commands default to false. */
  dm?: boolean;
};

const ORDER: readonly ChatCommandName[] = [
  "help", "menu", "whoami", "status", "new", "threads", "rename", "archive", "agent", "agents",
  "model", "thinking", "usage", "plan", "compact", "abort", "stop", "bind", "unbind", "memory",
  "schedules", "bots", "orchestrator", "settings", "mcp", "prune", "reload", "restart", "connect",
  "approve", "invite", "server", "ping", "mod",
];

export const DISCORD_COMMANDS: readonly DiscordCommandSpec[] = ORDER.map((name) => {
  const entry = CATALOG.find((candidate) => candidate.name === name);
  if (!entry?.dc) throw new Error("the Discord order names a command with no Discord metadata: " + name);
  const meta = entry.dc;
  return {
    name,
    description: meta.description,
    group: meta.group,
    ...(meta.options === undefined ? {} : { options: meta.options }),
    ...(meta.ownerOnly === undefined ? {} : { ownerOnly: meta.ownerOnly }),
    ...(meta.dm === undefined ? {} : { dm: meta.dm }),
  };
});

const GROUP_ORDER: CommandGroup[] = ["threads", "run", "data", "owner", "setup"];
const GROUP_TITLES: Record<CommandGroup, string> = {
  threads: "Threads",
  run: "Run",
  data: "Data",
  owner: "Owner",
  setup: "Setup",
};

/** The command list grouped the way /help prints it, built from the catalog so the two cannot drift. */
export function commandGroups(): { title: string; names: string[] }[] {
  return GROUP_ORDER.map((group) => ({
    title: GROUP_TITLES[group],
    names: DISCORD_COMMANDS.filter((spec) => spec.group === group).map((spec) => "/" + spec.name),
  })).filter((entry) => entry.names.length > 0);
}

export function toApplicationCommand(spec: DiscordCommandSpec): DiscordApplicationCommand {
  return {
    name: spec.name,
    description: spec.description.slice(0, 100),
    type: 1,
    ...(spec.options?.length ? { options: [...spec.options] } : {}),
    ...(spec.ownerOnly ? { default_member_permissions: "0" } : {}),
    dm_permission: spec.dm ?? true,
  };
}

/** PUT the whole command set; this is also how stale commands are removed. */
export async function syncDiscordCommands(
  api: DiscordApi,
  applicationId: string,
  guildId?: string,
): Promise<{ count: number }> {
  try {
    await api.registerCommands(applicationId, DISCORD_COMMANDS.map(toApplicationCommand), guildId);
    log.info("discord.commands", { applicationId, guildId: guildId ?? "global", count: DISCORD_COMMANDS.length });
    return { count: DISCORD_COMMANDS.length };
  } catch (error) {
    log.warn("discord.commands_failed", { applicationId, ...errorFields(error) });
    throw error;
  }
}
