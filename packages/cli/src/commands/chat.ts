import { type Parsed, flag, flagAll, has, numberFlag, subArgs } from "../args.ts";
import { duration, fail, json, paint, print, tableText } from "../output.ts";
import { call, command, need, only, out, type Ctx } from "../harness.ts";
import { DaemonClient, connectOrUndefined, daemonCall } from "../client.ts";
import { confirm, interactive, secret } from "../prompts.ts";
import { runStop, startDetached } from "./daemon.ts";
import { useBotRegistry } from "../bots.ts";
import { addUser, approvePending, denyPending, loadUsers, removeUser, setOwner } from "../../../telegram/src/users.ts";
import { addBot, botByLabel, defaultBot, loadRegistry, maskToken, publicRegistry, RegistryError, removeBot, setBotEnabled, setDefaultBot } from "../../../telegram/src/registry.ts";
import { loadState, setHealth } from "../../../telegram/src/state.ts";
import { BotApi } from "../../../telegram/src/client.ts";
import { syncBotCommands } from "../../../telegram/src/command-catalog.ts";
import { addDiscordBot, defaultDiscordBot, discordBotByLabel, loadDiscordRegistry, maskDiscordToken, publicDiscordRegistry, removeDiscordBot, setDefaultDiscordBot, setDiscordBotDefaultAgent, setDiscordBotEnabled } from "../../../discord/src/registry.ts";
import { addDiscordUser, approveDiscordPending, denyDiscordPending, loadDiscordUsers, removeDiscordUser, setDiscordOwner } from "../../../discord/src/users.ts";
import { loadDiscordState } from "../../../discord/src/state.ts";
import { DiscordApi } from "../../../discord/src/client.ts";
import { moderate } from "../../../discord/src/moderation.ts";
import { syncDiscordCommands } from "../../../discord/src/command-catalog.ts";
import type { ModerationAction } from "../../../discord/src/moderation.ts";
import { listAgents, readAgent } from "../../../core/src/agents.ts";
import { assignBotToAgent, normalizeBotAssignments, releaseBot, updateAgent } from "../../../core/src/agent-admin.ts";
import { readConfig, updateConfig, validateConfig, type ChatPlatform } from "../../../core/src/config.ts";
import { loadMcpConfig, saveMcpConfig } from "../../../core/src/mcp.ts";
import type { Allowlist } from "../../../core/src/bot-shared.ts";

type Room = { id: string; title: string; mode?: string; members: string[]; speaker: string | null };

export const runGroup = command("list", "usage: dura group <list|create|show|mode>", {
  list: async (c) =>
    out(c, await call<Room[]>("rooms.list"), (rooms) =>
      rooms.length === 0
        ? "no groups; create one with: dura group create --title <name> --members a,b"
        : tableText(["id", "title", "mode", "members", "speaker"], rooms.map((room) => [room.id, room.title, room.mode ?? "-", room.members.join(", "), room.speaker ?? "-"]))),
  create: async (c) => {
    const title = flag(c.parsed, "title") ?? fail("usage: dura group create --title <name> --members a,b", 2);
    const members = (flag(c.parsed, "members") ?? "").split(",").map((member) => member.trim()).filter(Boolean);
    if (members.length === 0) fail("--members is required", 2);
    out(c, await call<Room>("rooms.create", { title, members }), (room) => [paint("green", "created") + " " + room.id + " · " + room.title, paint("dim", "bind it in Telegram with: /bind " + room.id)]);
  },
  mode: async (c) => {
    const mode = c.rest[1];
    if (!c.arg || (mode !== "nyahut" && mode !== "moderator" && mode !== "silent")) fail("usage: dura group mode <id> nyahut|moderator|silent", 2);
    out(c, await call<Room | undefined>("rooms.update", { id: c.arg, patch: { mode } }), (room) => (room ? room.title + " → " + mode : "no such group"));
  },
  show: async (c) => {
    const id = need(c.arg, "usage: dura group show <id>");
    const room = (await call<Room[]>("rooms.list")).find((entry) => entry.id === id);
    if (!room) fail("unknown group: " + id, 4);
    out(c, room, () => [paint("bold", room.title + " (" + room.id + ")"), "mode " + (room.mode ?? "-") + " · members " + room.members.join(", ") + " · speaker " + (room.speaker ?? "-")]);
  },
});

type Session = { id: string; title: string; agent?: string; updatedAt: number; deletedAt?: number; purpose?: string; room?: unknown };
type Prune = {
  olderThanDays: number; candidates: { id: string; title: string; agent?: string; updatedAt: number; group: boolean; purpose?: string }[];
  deleted: number; purged: number; failed: { id: string; error: string }[];
};

const age = (ms: number): string => duration(Math.max(0, Date.now() - ms));

export const runThread = command("list", "usage: dura thread <list|prune|delete|restore|purge|purge-deleted>", {
  list: async (c) => {
    const days = numberFlag(c.parsed, "days");
    const sessions = await call<Session[]>("sessions.list", { includeDeleted: has(c.parsed, "deleted") });
    const stale = sessions.filter((session) => !session.deletedAt && days !== undefined && session.updatedAt < Date.now() - days * 86_400_000);
    const rows = has(c.parsed, "stale") || days !== undefined ? stale : sessions;
    out(c, rows, (kept) =>
      kept.length === 0
        ? "no threads" + (days !== undefined ? " older than " + days + " days" : "")
        : tableText(["id", "title", "agent", "updated", "state"], kept.map((session) => [
            session.id,
            session.title.slice(0, 40),
            session.agent ?? "-",
            age(session.updatedAt),
            session.deletedAt ? paint("yellow", "deleted") : session.purpose ? session.purpose : session.room ? "group" : "active",
          ])));
  },
  prune: async (c) => pruneThreads(c),
  delete: async (c) => deleteOrRestore(c, true),
  restore: async (c) => deleteOrRestore(c, false),
  "purge-deleted": async (c) => {
    if (!has(c.parsed, "yes")) fail("purge-deleted is irreversible; pass --yes", 4);
    const result = await call<{ purged: number; failed: { id: string; error: string }[] }>("sessions.purgeDeleted", { olderThanDays: numberFlag(c.parsed, "days") ?? 0 });
    out(c, { ...result, reclaimedBytes: (await call<{ reclaimedBytes?: number }>("storage.cleanup")).reclaimedBytes ?? 0 }, (both) => paint("yellow", "purged") + " " + result.purged + " tombstone(s) · reclaimed " + String(both.reclaimedBytes) + " bytes");
  },
  purge: async (c) => {
    const id = need(c.arg, "usage: dura thread purge <id> --yes");
    if (!has(c.parsed, "yes")) fail("purge is irreversible; pass --yes", 4);
    out(c, await call("sessions.purge", { id }), () => paint("yellow", "purged") + " " + id + " (export written first)");
  },
});

async function deleteOrRestore(c: Ctx, remove: boolean): Promise<void> {
  const id = need(c.arg, "usage: dura thread " + (remove ? "delete" : "restore") + " <id>");
  out(c, await call("sessions." + (remove ? "delete" : "restore"), { id }), (result) => (result ? id + " " + (remove ? "deleted" : "restored") : "no thread " + id));
}

async function pruneThreads(c: Ctx): Promise<void> {
  const days = numberFlag(c.parsed, "days") ?? (await readConfig({ fresh: true })).storage.pruneAfterDays;
  const purge = has(c.parsed, "purge");
  if (days < 1) fail("--days must be at least 1", 2);
  const preview = await call<Prune>("sessions.prune", { olderThanDays: days, dryRun: true, includePurpose: has(c.parsed, "include-purpose") });
  if (c.json && has(c.parsed, "dry-run")) return json(preview);
  if (preview.candidates.length === 0) {
    if (c.json) return json({ ...preview, deleted: 0, purged: 0 });
    return print("nothing older than " + days + " days");
  }
  if (!c.json) {
    print([
      (purge ? paint("yellow", "purge") : "delete") + " " + preview.candidates.length + " thread(s) older than " + days + " days:",
      ...preview.candidates.slice(0, 20).map((candidate) => "  " + candidate.id + "  " + candidate.title.slice(0, 50) + "  (" + age(candidate.updatedAt) + ")"),
      ...(preview.candidates.length > 20 ? [paint("dim", "  … " + (preview.candidates.length - 20) + " more")] : []),
    ].join("\n"));
  }
  if (has(c.parsed, "dry-run")) return;
  if (!has(c.parsed, "yes") && (!interactive() || !(await confirm(purge ? "PURGE is irreversible. Continue?" : "Delete these threads?", false)))) {
    fail("pass --yes to confirm", 4);
  }
  const result = await call<Prune>("sessions.prune", { olderThanDays: days, purge, includePurpose: has(c.parsed, "include-purpose") });
  if (c.json) return json(result);
  print(paint("green", purge ? "purged " + result.purged : "deleted " + result.deleted) + (result.failed.length ? paint("red", " · " + result.failed.length + " failed") : ""));
  if (purge) print(paint("dim", "transcripts were exported to ~/.dura-file/exports first"));
  if (purge && has(c.parsed, "vacuum")) {
    print(paint("green", "vacuumed") + " " + duration(0) + " · reclaimed " + String((await call<{ reclaimedBytes?: number }>("storage.cleanup")).reclaimedBytes ?? 0) + " bytes");
  }
}

type McpStatus = { name: string; enabled: boolean; connected: boolean; state?: string; lazy?: boolean; tools: string[]; lastUsedAt?: string; error?: string };
type ToolInfo = { server: string; name: string; registeredName: string; description: string };

/** One word the owner can read: running, idle (sleeping until the next call), disabled or error. */
function paintState(server: McpStatus): string {
  const state = server.state ?? (server.connected ? "connected" : server.error ? "error" : "idle");
  if (state === "connected") return paint("green", "connected");
  if (state === "error") return paint("red", "error");
  if (state === "disabled") return paint("yellow", "disabled");
  return paint("cyan", "idle");
}

function parseEnv(values: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of values) {
    const index = entry.indexOf("=");
    if (index <= 0) fail("--env expects KEY=VALUE", 2);
    env[entry.slice(0, index)] = entry.slice(index + 1);
  }
  return env;
}

function parseCommand(c: Ctx): { command: string; args: string[] } {
  const positional = c.rest.slice(1);
  const explicit = flag(c.parsed, "command");
  if (explicit) return { command: explicit, args: [...flagAll(c.parsed, "arg"), ...positional] };
  if (positional.length === 0) fail("usage: dura mcp add <name> --command <cmd> [--arg x]… or: dura mcp add <name> -- <cmd> [args…]", 2);
  return { command: positional[0] ?? "", args: [...flagAll(c.parsed, "arg"), ...positional.slice(1)] };
}

/** A daemon that is up answers the mcp methods; a daemon that is down leaves the config file as the truth. */
async function mcpWithDaemon<T>(work: (client: DaemonClient) => Promise<T>): Promise<T | undefined> {
  const daemon = await connectOrUndefined();
  if (!daemon) return undefined;
  try {
    return await work(daemon);
  } finally {
    daemon.close();
  }
}

export const runMcp = command("list", "usage: dura mcp <list|add|remove|reload|tools|enable|disable|stop>", {
  list: async (c) => mcpList(c),
  status: async (c) => mcpList(c),
  tools: async (c) => mcpList(c),
  enable: async (c) => toggleMcp(c, true),
  disable: async (c) => toggleMcp(c, false),
  stop: async (c) => {
    const result = await mcpWithDaemon((client) => client.request<{ stopped: string[] }>("mcp.stop", c.arg ? { name: c.arg } : {}));
    if (result === undefined) fail("the daemon is not running; nothing to stop", 3);
    out(c, result, (stopped) => (stopped.stopped.length === 0 ? "nothing was running" : "stopped " + stopped.stopped.join(", ") + " · tools stay registered and respawn on demand"));
  },
  add: async (c) => {
    const name = need(c.arg, "usage: dura mcp add <name> --command <cmd> [--arg x]…");
    const { command: cmd, args } = parseCommand(c);
    const env = parseEnv(flagAll(c.parsed, "env"));
    const result = await mcpWithDaemon((client) => client.request<{ server: McpStatus; tools: string[]; rebound: number }>("mcp.add", { name, command: cmd, args, env }));
    if (result !== undefined) return out(c, result, (added) => [paint("green", "ready") + " " + name + " · " + added.tools.length + " tool(s) · " + added.rebound + " agents rebound · starts on first call, sleeps when idle", ...added.tools.map((tool) => "  " + tool)]);
    const config = await loadMcpConfig();
    if (config.servers.some((server) => server.name === name)) fail("an MCP server called " + name + " already exists", 4);
    config.servers.push({ name, enabled: true, command: cmd, ...(args.length > 0 ? { args } : {}), ...(Object.keys(env).length > 0 ? { env } : {}) });
    await saveMcpConfig(config);
    print("saved; start or restart the daemon to connect " + name);
  },
  remove: async (c) => {
    const name = need(c.arg, "usage: dura mcp remove <name>");
    const result = await mcpWithDaemon((client) => client.request<{ removed: boolean; rebound: number }>("mcp.remove", { name }));
    if (result !== undefined) return out(c, result, (gone) => (gone.removed ? "removed " + name + " · " + gone.rebound + " agents rebound" : "no MCP server " + name));
    const config = await loadMcpConfig();
    config.servers = config.servers.filter((server) => server.name !== name);
    await saveMcpConfig(config);
    print("removed from config; restart the daemon to apply");
  },
  reload: async (c) => {
    const result = await mcpWithDaemon((client) => client.request<{ servers: McpStatus[]; tools: string[] }>("mcp.reload"));
    if (result === undefined) fail("the daemon is not running; start it with dura start", 3);
    out(c, result, (loaded) => "reloaded · " + loaded.servers.length + " servers · " + loaded.tools.length + " tools");
  },
});

async function mcpList(c: Ctx): Promise<void> {
  const result = await mcpWithDaemon((client) => client.request<{ servers: McpStatus[]; tools: ToolInfo[] }>("mcp.list"));
  if (result !== undefined) {
    if (c.json) return json(result);
    return print([
      ...(result.servers.length === 0
        ? ["no MCP servers; add one with: dura mcp add <name> -- <command>"]
        : [tableText(["server", "state", "tools", "last used"], result.servers.map((server) => [server.name, paintState(server), String(server.tools.length), server.lastUsedAt ? server.lastUsedAt.replace("T", " ").slice(0, 19) : "—"]))]),
      ...result.tools.map((tool) => "  " + tool.registeredName + "  (" + tool.server + "/" + tool.name + ")"),
    ].join("\n"));
  }
  const config = await loadMcpConfig();
  out(c, config, () => (config.servers.length === 0 ? "no MCP servers configured" : tableText(["server", "command", "enabled"], config.servers.map((server) => [server.name, server.command + " " + (server.args ?? []).join(" "), server.enabled === false ? "no" : "yes"]))));
}

async function toggleMcp(c: Ctx, enabled: boolean): Promise<void> {
  const name = need(c.arg, "usage: dura mcp " + (enabled ? "enable" : "disable") + " <name>");
  const result = await mcpWithDaemon((client) => client.request<{ server: McpStatus; tools: string[]; rebound: number }>("mcp." + (enabled ? "enable" : "disable"), { name }));
  if (result !== undefined) return out(c, result, (toggled) => name + " " + (enabled ? "enabled" : "disabled") + " · " + toggled.tools.length + " tool(s) · " + toggled.rebound + " agents rebound");
  const config = await loadMcpConfig();
  const server = config.servers.find((entry) => entry.name === name);
  if (!server) fail("no MCP server " + name, 4);
  server.enabled = enabled;
  await saveMcpConfig(config);
  print("saved; restart the daemon to apply");
}

async function telegramApi(c: Ctx) {
  const registry = await loadRegistry();
  const bot = botByLabel(registry, flag(c.parsed, "bot") ?? registry.default) ?? defaultBot(registry);
  if (!bot) fail("no bots configured; run dura init (step 3) or dura bot add", 4);
  const config = await readConfig();
  return { bot, config, api: new BotApi({ token: bot.token, apiBase: config.telegram.apiBase, label: bot.label }) };
}

export const runTelegram = command("whoami", "usage: dura telegram <whoami|test> [--bot label]", {
  whoami: async (c) => {
    const { bot, api, config } = await telegramApi(c);
    const me = await api.getMe();
    out(c, { label: bot.label, ...me }, () => ["bot " + bot.label + " · @" + me.username + " · id " + me.id, "api " + config.telegram.apiBase]);
  },
  test: async (c) => {
    const { bot, api } = await telegramApi(c);
    const users = await loadUsers();
    if (!users.owner) fail("no owner yet; run dura init step 3", 4);
    const message = await api.sendMessage(users.owner, "dura test · " + new Date().toISOString());
    out(c, { label: bot.label, messageId: message.message_id, owner: users.owner }, () => paint("green", "sent") + " message " + message.message_id + " to owner " + users.owner + " via " + bot.label);
  },
});

function inviteUrl(applicationId: string): string {
  const bits: bigint[] = [1n << 10n, 1n << 11n, 1n << 38n, 1n << 35n, 1n << 34n, 1n << 16n, 1n << 15n, 1n << 14n, 1n << 6n, 1n << 13n, 1n << 40n, 1n << 1n, 1n << 2n, 1n << 7n];
  return "https://discord.com/oauth2/authorize?client_id=" + applicationId + "&permissions=" + bits.reduce((sum, bit) => sum | bit, 0n).toString() + "&scope=bot%20applications.commands";
}

async function discordApi(label?: string) {
  const registry = await loadDiscordRegistry();
  const entry = label ? discordBotByLabel(registry, label) : defaultDiscordBot(registry);
  if (!entry) fail("no Discord bot configured; run dura init --platform discord", 4);
  return { entry, api: new DiscordApi({ token: entry.token, apiBase: (await readConfig()).discord.apiBase, label: entry.label }) };
}

export const runDiscord = command("whoami", "usage: dura discord <whoami|test|invite|threads|mod|commands|list>", {
  whoami: async (c) => {
    const { entry, api } = await discordApi(flag(c.parsed, "bot"));
    const me = await api.getMe();
    const applicationId = (await api.getApplication().catch(() => undefined))?.id ?? entry.applicationId;
    out(c, { label: entry.label, id: me.id, username: me.username, applicationId }, () => ["bot " + entry.label + " · @ " + me.username + " · id " + me.id, "application " + applicationId, "invite " + inviteUrl(applicationId)]);
  },
  test: async (c) => {
    const { entry, api } = await discordApi(flag(c.parsed, "bot"));
    const users = await loadDiscordUsers();
    if (!users.owner) fail("no owner yet; run dura init --platform discord", 4);
    const message = await api.sendMessage((await api.createDM(users.owner)).id, { content: "dura test · " + new Date().toISOString(), allowed_mentions: { parse: [] } });
    out(c, { label: entry.label, messageId: message.id, owner: users.owner }, () => paint("green", "sent") + " message " + message.id + " to owner " + users.owner + " via " + entry.label);
  },
  invite: async (c) => {
    const { entry } = await discordApi(flag(c.parsed, "bot"));
    out(c, { url: inviteUrl(entry.applicationId), applicationId: entry.applicationId }, () => [paint("green", "invite URL") + " (bot + applications.commands):", inviteUrl(entry.applicationId), paint("dim", "Enable Message Content Intent in the Developer Portal before inviting.")]);
  },
  threads: async (c) => {
    const guildId = flag(c.parsed, "guild") ?? fail("usage: dura discord threads --guild <id>", 2);
    const via = await daemonCall<{ id: string; name?: string; archived?: boolean }[]>("discord.threads", { guildId });
    if (via.called) return out(c, via.result, (threads) => threads.map((thread) => "· " + (thread.name ?? thread.id) + " · " + thread.id + (thread.archived ? " · archived" : "")));
    const threads = await (await discordApi(flag(c.parsed, "bot"))).api.listActiveThreads(guildId);
    out(c, threads, (list) => list.map((thread) => "· " + (thread.name ?? thread.id) + " · " + thread.id));
  },
  mod: async (c) => {
    const action = c.rest[1] as ModerationAction | undefined;
    if (!action || !["timeout", "kick", "ban", "unban", "warn"].includes(action)) fail("usage: dura discord mod <timeout|kick|ban|unban|warn> --guild <id> --user <id> --reason <text>", 2);
    if ((action === "kick" || action === "ban") && !has(c.parsed, "yes")) fail("refusing to " + action + " without --yes", 4);
    const guildId = flag(c.parsed, "guild") ?? fail("--guild is required", 2);
    const userId = flag(c.parsed, "user") ?? fail("--user is required", 2);
    const reason = flag(c.parsed, "reason") ?? fail("--reason is required", 2);
    const extra = { ...(action === "timeout" ? { minutes: Number(flag(c.parsed, "minutes") ?? "10") } : {}), ...(action === "ban" ? { deleteDays: Number(flag(c.parsed, "delete-days") ?? "0") } : {}) };
    const via = await daemonCall<{ ok: boolean; text?: string; error?: string }>("discord.mod", { action, guildId, userId, reason, ...extra });
    if (via.called) {
      if (!via.result.ok) fail(via.result.error ?? "moderation failed", 1);
      return out(c, via.result, (done) => paint("green", "ok") + " " + (done.text ?? action));
    }
    const { entry, api } = await discordApi(flag(c.parsed, "bot"));
    const result = await moderate(api, { action, guildId, userId, moderatorId: "cli", botId: entry.botId, reason, ...extra });
    if (!result.ok) fail(result.error, 1);
    out(c, result, (done) => paint("green", "ok") + " " + done.text);
  },
  commands: async (c) => {
    if ((c.rest[1] ?? "sync") !== "sync") fail("usage: dura discord commands sync", 2);
    const label = flag(c.parsed, "bot");
    const via = await daemonCall<{ count: number }>("discord.commands", label ? { label } : {});
    if (via.called) return out(c, via.result, (synced) => paint("green", "synced") + " " + synced.count + " commands");
    const { entry, api } = await discordApi(label);
    out(c, await syncDiscordCommands(api, entry.applicationId), (synced) => paint("green", "synced") + " " + synced.count + " commands");
  },
  list: async (c) => {
    const registry = await loadDiscordRegistry();
    out(c, publicDiscordRegistry(registry), () => registry.bots.map((entry) => "· " + entry.label + " · @" + entry.username + " · default " + (entry.defaultAgent ?? "none")));
  },
});

const slugify = (value: string, stripBot: boolean): string => {
  const base = stripBot ? value.replace(/_?bot$/i, "") : value;
  return base.replace(/[^a-zA-Z0-9-]+/g, "-").toLowerCase().replace(/^-+|-+$/g, "").slice(0, 32) || "bot";
};

async function telegramApiFor(label: string): Promise<BotApi> {
  const bot = botByLabel(await loadRegistry(), label);
  if (!bot) fail("unknown bot: " + label + " (dura bot list)", 4);
  return new BotApi({ token: bot.token, apiBase: (await readConfig()).telegram.apiBase, label });
}

export const runBot = only(async ({ parsed }) => {
  await ((await readConfig()).chat.active === "discord" ? discordBotCommand : telegramBotCommand)(parsed);
});

const telegramBotCommand = command("list", "usage: dura bot <list|add|connect|disconnect|normalize|remove|default|enable|disable|test>", {
  list: async (c) => {
    const [registry, state, agents] = await Promise.all([loadRegistry(), loadState(), listAgents()]);
    if (c.json) {
      return json({
        ...publicRegistry(registry),
        health: Object.fromEntries(Object.entries(state.bots).map(([label, bot]) => [label, bot.health])),
        agents: Object.fromEntries(registry.bots.map((bot) => [bot.label, agents.filter((agent) => agent.telegramBot === bot.label).length])),
      });
    }
    if (registry.bots.length === 0) return print("no bots yet; run dura init (step 3) or dura bot add");
    print(tableText(["label", "username", "agent", "default", "enabled", "poll"], registry.bots.map((bot) => [
      bot.label,
      "@" + bot.username,
      agents.find((agent) => agent.telegramBot === bot.label)?.id ?? paint("yellow", "unpaired"),
      bot.label === registry.default ? paint("green", "yes") : "",
      bot.enabled ? "yes" : "no",
      state.bots[bot.label]?.health.ok === true ? paint("green", "ok") : state.bots[bot.label]?.health.lastError ? paint("red", "error") : "unknown",
    ])));
  },
  add: async (c) => {
    const parsed = c.parsed;
    let token = flag(parsed, "token");
    const env = process.env.DURA_TELEGRAM_BOTS;
    if (!token && env) {
      const pair = env.split(",")[0];
      if (pair && pair.includes(":")) token = pair.slice(pair.indexOf(":") + 1);
      if (env.split(",").map((part) => part.split(":")[0]).length > 1) print(paint("dim", "using the first token from DURA_TELEGRAM_BOTS; add the rest one by one"));
    }
    if (!token) token = await secret("Bot token from @BotFather");
    if (!token.includes(":")) fail("that does not look like a bot token", 2);
    const added = await daemonCall<{ label: string; username: string }>("bots.add", { token, ...(flag(parsed, "label") ? { label: flag(parsed, "label") } : {}) });
    if (added.called) {
      const agent = flag(parsed, "agent");
      // The daemon went away between the two calls is handled below: pair locally so the success
      // message never claims a pairing that did not happen.
      if (agent && !(await daemonCall("bots.pair", { bot: added.result.label, agent })).called) {
        await useBotRegistry();
        await assignBotToAgent(added.result.label, agent, "cli");
      }
      if (c.json) return json({ ...added.result, agent: agent ?? null });
      return print([paint("green", "bot added") + " " + added.result.label + " · @" + added.result.username + " · " + (agent ? "agent " + agent : paint("yellow", "unpaired")), ...(agent ? [] : [paint("dim", "connect it with: dura bot connect " + added.result.label + " <agent>")])].join("\n"));
    }
    const api = new BotApi({ token, apiBase: (await readConfig()).telegram.apiBase });
    const me = await api.getMe();
    if (!me.username) fail("the bot has no username", 4);
    const label = (flag(parsed, "label") ?? slugify(me.username, true)).toLowerCase();
    try {
      await addBot({ label, token, botId: String(me.id), username: me.username });
    } catch (error) {
      if (error instanceof RegistryError) fail(error.message, 4);
      throw error;
    }
    const synced = await syncBotCommands(api).catch(() => ({ cleared: 0, set: 0 }));
    print(paint("dim", "commands synced: " + synced.set + " scopes, " + synced.cleared + " old sets cleared"));
    const agent = flag(parsed, "agent");
    if (agent) {
      await useBotRegistry();
      await assignBotToAgent(label, agent, "cli");
    }
    if (c.json) return json({ label, username: me.username, botId: me.id, agent: agent ?? null });
    print([paint("green", "bot added") + " " + label + " · @" + me.username + " · token " + maskToken(token), paint("dim", agent ? "connected to " + agent : "unpaired; connect it with: dura bot connect " + label + " <agent>")].join("\n"));
  },
  connect: async (c) => {
    const label = need(c.arg, "usage: dura bot connect <label> <agent-id>");
    const agent = c.rest[1] ?? fail("usage: dura bot connect <label> <agent-id>", 2);
    const paired = await daemonCall<{ agentId: string; freed: string[] }>("bots.pair", { bot: label, agent });
    if (paired.called) return out(c, paired.result, (result) => paint("green", "connected") + " " + label + " → " + agent + (result.freed.length ? " · unpaired " + result.freed.join(", ") : ""));
    await useBotRegistry();
    await assignBotToAgent(label, agent, "cli");
    print(paint("green", "connected") + " " + label + " → " + agent + " (restart the daemon to rebind)");
  },
  disconnect: async (c) => {
    const label = need(c.arg, "usage: dura bot disconnect <label>");
    const released = await daemonCall<{ freed: string[] }>("bots.release", { bot: label });
    if (released.called) return out(c, released.result, (result) => (result.freed.length ? "unpaired " + result.freed.join(", ") : "no agent held " + label));
    print("unpaired " + (await releaseBot(label, "cli")).join(", "));
  },
  normalize: async (c) => {
    const normalized = await daemonCall<{ cleared: { agentId: string; bot: string }[] }>("bots.normalize");
    if (normalized.called) return out(c, normalized.result, (result) => (result.cleared.length ? "unpaired: " + result.cleared.map((entry) => entry.agentId).join(", ") : "no duplicate bot assignments"));
    const cleared = await normalizeBotAssignments();
    print(cleared.length ? "unpaired: " + cleared.map((entry) => entry.agentId).join(", ") : "no duplicate bot assignments");
  },
  remove: async (c) => {
    const label = need(c.arg, "usage: dura bot remove <label>");
    const used = (await listAgents()).filter((agent) => agent.telegramBot === label);
    if (used.length > 0) fail("agents still use this bot: " + used.map((agent) => agent.id).join(", ") + "; reassign them first", 4);
    if ((await loadRegistry()).bots.some((bot) => bot.label === label)) await removeBot(label);
    out(c, { removed: true, label }, () => "removed bot " + label);
  },
  default: async (c) => {
    const label = need(c.arg, "usage: dura bot default <label>");
    await setDefaultBot(label);
    print("default bot: " + label);
  },
  enable: async (c) => toggleBot(c, true),
  disable: async (c) => toggleBot(c, false),
  test: async (c) => {
    const registry = await loadRegistry();
    const labels = c.arg ? [c.arg] : registry.bots.map((bot) => bot.label);
    if (labels.length === 0) fail("no bots configured", 4);
    const state = await loadState();
    const rows: string[][] = [];
    for (const label of labels) {
      const api = await telegramApiFor(label);
      try {
        const me = await api.getMe();
        await setHealth(state, label, { ok: true, checkedAt: Date.now(), username: me.username });
        rows.push([label, paint("green", "ok"), "@" + me.username + " · id " + me.id]);
      } catch (error) {
        await setHealth(state, label, { ok: false, checkedAt: Date.now(), lastError: String(error) });
        rows.push([label, paint("red", "FAIL"), String(error)]);
      }
    }
    out(c, { results: rows }, () => tableText(["bot", "result", "detail"], rows));
  },
});

async function toggleBot(c: Ctx, enabled: boolean): Promise<void> {
  const label = need(c.arg, "usage: dura bot " + (enabled ? "enable" : "disable") + " <label>");
  await setBotEnabled(label, enabled);
  print(label + " " + (enabled ? "enabled" : "disabled"));
}

const discordBotCommand = command("list", "usage: dura bot <list|add|connect|disconnect|remove|default|enable|disable|test|normalize>", {
  list: async (c) => {
    const [registry, state] = await Promise.all([loadDiscordRegistry(), loadDiscordState()]);
    if (c.json) return json({ ...publicDiscordRegistry(registry), health: state.bots });
    if (registry.bots.length === 0) return print("no Discord bots yet; run dura init --platform discord or dura bot add");
    print(tableText(["label", "username", "default agent", "default", "enabled", "gateway"], registry.bots.map((bot) => [
      bot.label,
      "@" + bot.username,
      bot.defaultAgent ?? paint("yellow", "none"),
      bot.label === registry.default ? paint("green", "yes") : "",
      bot.enabled ? "yes" : "no",
      state.bots[bot.label]?.health.ok ? paint("green", "ready") : state.bots[bot.label]?.health.lastError ? paint("red", "error") : "unknown",
    ])));
  },
  add: async (c) => {
    const parsed = c.parsed;
    let token = flag(parsed, "token") ?? process.env.DURA_DISCORD_TOKEN;
    if (!token) {
      const pair = process.env.DURA_DISCORD_BOTS?.split(",")[0];
      if (pair?.includes(":")) token = pair.slice(pair.indexOf(":") + 1);
    }
    if (!token) token = await secret("Discord bot token");
    if (!token.trim()) fail("a token is required", 2);
    const api = new DiscordApi({ token: token.trim(), apiBase: (await readConfig()).discord.apiBase });
    const me = await api.getMe().catch((error) => fail("Discord rejected the token: " + (error instanceof Error ? error.message : String(error)), 4));
    const application = await api.getApplication().catch(() => undefined);
    const label = (flag(parsed, "label") ?? slugify(me.username, false)).toLowerCase();
    const agent = flag(parsed, "agent");
    if (agent && !(await readAgent(agent))) fail("unknown agent: " + agent, 4);
    const added = await daemonCall<{ label: string; username: string; agent: string | null }>("bots.add", { token: token.trim(), label, ...(agent ? { agent } : {}) });
    if (added.called) return out(c, added.result, (result) => paint("green", "bot added") + " " + result.label + " · @" + result.username + (result.agent ? " · default " + result.agent : ""));
    await addDiscordBot({ label, token: token.trim(), applicationId: application?.id ?? me.id, botId: me.id, username: me.username, ...(agent ? { defaultAgent: agent } : {}) });
    out(c, { label, username: me.username, botId: me.id, agent: agent ?? null }, () => paint("green", "bot added") + " " + label + " · @" + me.username + " · token " + maskDiscordToken(token));
  },
  connect: async (c) => {
    const label = need(c.arg, "usage: dura bot connect <label> <agent-id>");
    const agent = c.rest[1] ?? fail("usage: dura bot connect <label> <agent-id>", 2);
    if (!(await readAgent(agent))) fail("unknown agent: " + agent, 4);
    const paired = await daemonCall<{ agentId: string; freed: string[] }>("bots.pair", { bot: label, agent });
    if (paired.called) return out(c, paired.result, () => paint("green", "default agent") + " " + label + " → " + agent);
    await setDiscordBotDefaultAgent(label, agent);
    print(paint("green", "default agent") + " " + label + " → " + agent + " (restart the daemon to apply)");
  },
  disconnect: async (c) => {
    const label = need(c.arg, "usage: dura bot disconnect <label>");
    const released = await daemonCall<{ freed: string[] }>("bots.release", { bot: label });
    if (released.called) return out(c, released.result, (result) => (result.freed.length ? "cleared " + result.freed.join(", ") : "no default agent on " + label));
    await setDiscordBotDefaultAgent(label, null);
    print("cleared default agent on " + label);
  },
  remove: async (c) => {
    const label = need(c.arg, "usage: dura bot remove <label>");
    if (!(await daemonCall("bots.remove", { label })).called) await removeDiscordBot(label);
    out(c, { removed: true, label }, () => "removed bot " + label);
  },
  default: async (c) => {
    const label = need(c.arg, "usage: dura bot default <label>");
    await setDefaultDiscordBot(label);
    print("default bot: " + label);
  },
  enable: async (c) => toggleDiscordBot(c, true),
  disable: async (c) => toggleDiscordBot(c, false),
  test: async (c) => {
    const registry = await loadDiscordRegistry();
    const bots = c.arg ? [discordBotByLabel(registry, c.arg)].filter(Boolean) : registry.bots;
    if (bots.length === 0) fail("no bots configured", 4);
    const apiBase = (await readConfig()).discord.apiBase;
    const rows: string[][] = [];
    for (const bot of bots) {
      if (!bot) continue;
      try {
        const me = await new DiscordApi({ token: bot.token, apiBase, label: bot.label }).getMe();
        rows.push([bot.label, paint("green", "ok"), "@" + me.username + " · id " + me.id]);
      } catch (error) {
        rows.push([bot.label, paint("red", "FAIL"), String(error)]);
      }
    }
    out(c, { results: rows }, () => tableText(["bot", "result", "detail"], rows));
  },
  normalize: async () => print("Discord has no per-agent bot assignments; nothing to normalize."),
});

async function toggleDiscordBot(c: Ctx, enabled: boolean): Promise<void> {
  const label = need(c.arg, "usage: dura bot " + (enabled ? "enable" : "disable") + " <label>");
  if ((await daemonCall(enabled ? "bots.enable" : "bots.disable", { label })).called) return print(label + " " + (enabled ? "enabled" : "disabled"));
  await setDiscordBotEnabled(label, enabled);
  print(label + " " + (enabled ? "enabled" : "disabled") + " (restart to apply)");
}

type UserOps = {
  load: () => Promise<Allowlist>;
  add: (users: Allowlist, id: string, username?: string, addedBy?: string) => Promise<Allowlist>;
  remove: (users: Allowlist, id: string) => Promise<Allowlist>;
  owner: (users: Allowlist, id: string, username?: string) => Promise<Allowlist>;
  approve: (users: Allowlist, id: string, addedBy?: string) => Promise<Allowlist>;
  deny: (users: Allowlist, id: string) => Promise<Allowlist>;
};

/** The allowlist is one command over two registries: the active surface picks which file is edited. */
function allowlist(surface: "telegram" | "discord") {
  const api: UserOps = surface === "telegram"
    ? { load: loadUsers, add: addUser, remove: removeUser, owner: setOwner, approve: approvePending, deny: denyPending }
    : { load: loadDiscordUsers, add: addDiscordUser, remove: removeDiscordUser, owner: setDiscordOwner, approve: approveDiscordPending, deny: denyDiscordPending };
  const label = surface === "telegram" ? "telegram-id" : "discord-id";
  const usage = (action: string, extra = ""): string => "usage: dura user " + action + " <" + label + ">" + extra;
  return command("list", surface === "telegram" ? "usage: dura user <list|add|remove|owner|pending|approve|deny|invite>" : "usage: dura user <list|add|remove|owner|pending|approve|deny>", {
    list: async (c) => {
      const users = await api.load();
      if (c.json) return json(users);
      print([tableText(["id", "username", "role", "added"], users.users.map((user) => [user.id, user.username ?? "-", user.role, new Date(user.addedAt).toLocaleDateString()])), ...(users.owner === null ? [paint("yellow", surface === "telegram" ? "no owner yet; run dura init step 3 or dura user owner <id>" : "no owner yet; run dura init --platform discord or dura user owner <id>")] : [])].join("\n"));
    },
    add: async (c) => {
      const id = need(c.arg, usage("add", " [--username name]"));
      out(c, await api.add(await api.load(), id, flag(c.parsed, "username"), "cli"), (users) => paint("green", "added") + " " + id + " · " + users.users.length + " allowed users");
    },
    owner: async (c) => {
      const id = need(c.arg, usage("owner"));
      out(c, await api.owner(await api.load(), id, flag(c.parsed, "username")), () => paint("green", "owner set") + " " + id);
    },
    remove: async (c) => {
      const id = need(c.arg, usage("remove"));
      out(c, await api.remove(await api.load(), id), () => "removed " + id);
    },
    pending: async (c) => {
      const users = await api.load();
      out(c, users.pending, (pending) => (pending.length === 0 ? "no pending users" : tableText(["id", "username", "first seen", "last text"], pending.map((user) => [user.id, user.username ?? "-", new Date(user.firstSeenAt).toLocaleString(), user.lastText ?? "-"]))));
    },
    approve: async (c) => {
      const id = need(c.arg, usage("approve"));
      out(c, await api.approve(await api.load(), id, "cli"), () => paint("green", "approved") + " " + id);
    },
    deny: async (c) => {
      const id = need(c.arg, usage("deny"));
      out(c, await api.deny(await api.load(), id), () => "denied " + id);
    },
    invite: async (c) => inviteUser(c, surface),
  });
}

async function inviteUser(c: Ctx, surface: "telegram" | "discord"): Promise<void> {
  if (surface === "discord") fail("Discord uses a bot invite URL: dura discord invite", 2);
  const chat = flag(c.parsed, "chat") ?? fail("usage: dura user invite --chat <chat-id> [--bot label]", 2);
  const registry = await loadRegistry();
  const label = flag(c.parsed, "bot") ?? registry.default;
  const bot = botByLabel(registry, label);
  if (!bot) fail("unknown bot: " + label, 4);
  const link = await new BotApi({ token: bot.token, apiBase: (await readConfig()).telegram.apiBase, label }).createInviteLink(chat, "dura", 1);
  out(c, { link }, () => [paint("green", "invite link") + " (single use, 24h):", link, paint("dim", "a bot cannot add members directly; send this link, then add the user id with dura user add")]);
}

const telegramUser = allowlist("telegram");
const discordUser = allowlist("discord");

export const runUser = only(async ({ parsed }) => {
  await ((await readConfig()).chat.active === "discord" ? discordUser : telegramUser)(parsed);
});

function parsePlatform(value: string | undefined): ChatPlatform {
  if (value === "telegram" || value === "discord") return value;
  fail("usage: dura chat use <telegram|discord>", 2);
  throw new Error("unreachable");
}

async function readiness(platform: ChatPlatform): Promise<{ ready: boolean; detail: string }> {
  const [bots, owner] = platform === "telegram"
    ? await Promise.all([loadRegistry(), loadUsers()]).then(([registry, users]) => [registry.bots.length, users.owner] as const)
    : await Promise.all([loadDiscordRegistry(), loadDiscordUsers()]).then(([registry, users]) => [registry.bots.length, users.owner] as const);
  return { ready: bots > 0 && Boolean(owner), detail: bots + " bot(s), owner " + (owner ?? "missing") };
}

async function daemonStatus(): Promise<Record<string, unknown> | undefined> {
  const daemon = await daemonCall<Record<string, unknown>>("status");
  return daemon.called ? daemon.result : undefined;
}

export const runChat = command("show", "usage: dura chat <show|use|status>", {
  show: async (c) => chatShow(c),
  status: async (c) => chatShow(c),
  use: async (c) => {
    const platform = parsePlatform(c.arg);
    const config = await readConfig({ fresh: true });
    if (config.chat.active === platform) return print("already active: " + platform);
    const targetReady = await readiness(platform);
    if (!targetReady.ready) fail("the " + platform + " surface is not configured (" + targetReady.detail + "); run: dura init --platform " + platform, 4);
    const previous = config.chat.active;
    const wasRunning = Boolean(await daemonStatus());
    if (wasRunning) await runStop(subArgs());
    await updateConfig({ chat: { active: platform }, setup: { verifiedAt: null } });
    if (platform === "discord" && !has(c.parsed, "no-tools")) {
      let added = 0;
      for (const agent of await listAgents()) {
        if (agent.tools.includes("discord")) continue;
        await updateAgent({ id: agent.id, tools: [...agent.tools, "discord"], caller: "chat-use" });
        added += 1;
      }
      if (added > 0) print(paint("dim", "added the discord tool to " + added + " agent(s)"));
    }
    print(paint("green", "active surface") + " " + platform);
    if (!wasRunning) return print(paint("dim", "start it with: dura start"));
    try {
      await startDetached(c.parsed);
      const client = await DaemonClient.connect();
      let result: { ok: boolean; checks: { name: string; ok: boolean; detail: string; required: boolean }[] };
      try {
        result = await client.request("verify.run", { agentPing: !has(c.parsed, "no-agent-ping") }, 180_000);
      } finally {
        client.close();
      }
      print(tableText(["check", "", "detail"], result.checks.map((check) => [check.name, check.ok ? paint("green", "ok") : check.required ? paint("red", "FAIL") : paint("yellow", "warn"), check.detail])));
      if (!result.ok) throw new Error("connection test failed; run: dura verify");
    } catch (error) {
      print([paint("red", "switch failed: " + (error instanceof Error ? error.message : String(error))), paint("yellow", "restoring " + previous)].join("\n"));
      await runStop(subArgs()).catch(() => undefined);
      await updateConfig({ chat: { active: previous }, setup: { verifiedAt: null } });
      await startDetached(c.parsed).catch((restoreError) => print(paint("red", "could not restart " + previous + ": " + String(restoreError))));
      process.exit(1);
    }
  },
});

async function chatShow(c: Ctx): Promise<void> {
  const config = await readConfig({ fresh: true });
  const problems = validateConfig(config);
  const running = await daemonStatus();
  const telegram = await readiness("telegram");
  const discord = await readiness("discord");
  const active = running ? ((running.channels as { platform?: string } | null)?.platform ?? "none") : "not running";
  if (c.json) return json({ active: config.chat.active, running: active, problems, telegram, discord, status: running ?? null });
  print([
    paint("bold", "Chat surface"),
    "active  " + config.chat.active + (config.setup.verifiedAt ? " · verified" : " · not verified"),
    "running " + active + (running && active !== config.chat.active ? paint("yellow", " · restart required") : ""),
    "telegram " + (telegram.ready ? paint("green", telegram.detail) : paint("yellow", telegram.detail)),
    "discord  " + (discord.ready ? paint("green", discord.detail) : paint("yellow", discord.detail)),
    ...(problems.length > 0 ? ["", paint("red", "config problems:"), ...problems.map((problem) => "· " + problem)] : []),
  ].join("\n"));
}
