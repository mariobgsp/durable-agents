import { cp, mkdir, readFile, rename, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { type Parsed, flag, has, subArgs } from "../args.ts";
import { bytes, fail, json, paint, print, tableText } from "../output.ts";
import { only, out } from "../harness.ts";
import { ask, choose, confirm, interactive, secret } from "../prompts.ts";
import { DaemonClient, connectOrUndefined } from "../client.ts";
import { run } from "../exec.ts";
import { runStop, startDetached } from "./daemon.ts";
import { useBotRegistry } from "../bots.ts";
import { createAgent } from "../../../core/src/agent-admin.ts";
import { listAgents, readAgent } from "../../../core/src/agents.ts";
import { completeStep, isSurfaceComplete, readConfig, surfaceStep, updateConfig, type ChatPlatform, type DuraConfig } from "../../../core/src/config.ts";
import { createOrchestrator, hydrateOrchestrator, orchestratorId } from "../../../core/src/orchestrator.ts";
import { addProviderKey, builtinProviderIds, providerRows } from "../../../core/src/providers.ts";
import { models } from "../../../core/src/models.ts";
import { BotApi } from "../../../telegram/src/client.ts";
import { addBot, defaultBot, loadRegistry, setDefaultBot } from "../../../telegram/src/registry.ts";
import { loadUsers, setOwner } from "../../../telegram/src/users.ts";
import { DiscordApi } from "../../../discord/src/client.ts";
import { addDiscordBot, defaultDiscordBot, loadDiscordRegistry, setDefaultDiscordBot, setDiscordBotDefaultAgent } from "../../../discord/src/registry.ts";
import { loadDiscordUsers, setDiscordOwner } from "../../../discord/src/users.ts";
import { duraHome, repoRoot } from "../../../core/src/paths.ts";
import { runService } from "./unit.ts";

/**
 * The setup wizard. Strictly sequential — 1 Agents, 2 Provider, 3 Chat surface, 4 Service, 5
 * Connection test — with completion recorded in config.setup so a re-run resumes at the first
 * unfinished step and a passing test is the only proof of success. Step 3 chooses Telegram or
 * Discord; only that surface is configured, and only one is ever active.
 */

type Staged = { name: string; id?: string; responsibility?: string; telegramBot?: string; orchestrator: boolean };
type WizardState = { staged: Staged[] };

const STEPS = ["agents", "provider", "chat", "service", "test"] as const;
type Step = (typeof STEPS)[number];
const TITLES: Record<Step, string> = { agents: "Agents", provider: "Provider", chat: "Chat surface", service: "Service and tuning", test: "Connection test" };
const stepNumber = (step: Step): number => STEPS.indexOf(step) + 1;
const stepHeading = (step: Step, title: string): string => paint("bold", "Step " + stepNumber(step) + " of 5 — " + title);
const stagedLabel = (name: string): string => paint("green", "staged") + " " + name;

async function daemonRunning(): Promise<boolean> {
  const client = await connectOrUndefined();
  client?.close();
  return client !== undefined;
}

async function waitForDaemon(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await daemonRunning()) return true;
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

async function maybeMigration(): Promise<void> {
  const source = resolve(repoRoot, "data");
  // Threads live in app.sqlite now; an older home still proves itself with sessions.json.
  const hasSource = await Promise.all(["app.sqlite", "sessions.json"].map((name) => stat(resolve(source, name)).then(() => true).catch(() => false))).then((found) => found.some(Boolean));
  const hasDest = await stat(resolve(duraHome, "app.sqlite")).then(() => true).catch(() => false);
  if (!hasSource || hasDest) return;
  if (!(await confirm("Existing data found at " + source + ". Import it into " + duraHome + "?", true))) return;
  await runMigrate({ positional: [], flags: new Map(), booleans: new Set(["yes"]) });
}

async function stepAgents(state: WizardState, config: DuraConfig, parsed: Parsed): Promise<void> {
  print(stepHeading("agents", "Agent setup"));
  print(paint("dim", "Model is chosen in step 2 and the bot in step 3; agents are written at the end of step 3."));
  await hydrateOrchestrator();
  const current = orchestratorId();
  const agents = await listAgents();
  if (!current) {
    if (has(parsed, "yes") || (await confirm("No orchestrator exists. Create one now?", true))) {
      const name = await ask("Orchestrator name", "Orchestrator");
      state.staged.push({ name, id: "orchestrator", responsibility: await ask("What does it own? (one line, optional)", "plans work and keeps the team coherent"), orchestrator: true });
      print(stagedLabel(name) + " as the orchestrator (model in step 2, bot in step 3)");
    } else {
      print(paint("yellow", "no orchestrator; the bot will ask you again on the first message"));
    }
  } else {
    const files = await readAgent(current);
    print("current orchestrator: " + (files?.record.name ?? current) + " (" + current + ")");
    if (await confirm("Replace it? (the old agent stays as a normal agent)", false)) {
      state.staged.push({ name: await ask("New orchestrator name", "Orchestrator"), id: "orchestrator-" + Date.now().toString(36), orchestrator: true });
      print(stagedLabel("replacement orchestrator; it becomes the pointer at the end of step 3"));
    }
  }
  print(["", "existing agents: " + (agents.length === 0 ? "none" : agents.map((agent) => agent.id).join(", "))].join("\n"));
  let more = await confirm("Create another agent now?", false);
  while (more) {
    const name = await ask("Agent name");
    if (!name.trim()) {
      print(paint("yellow", "a name is required"));
    } else {
      const responsibility = await ask("Responsibility (one line, optional)", "");
      state.staged.push({ name, responsibility: responsibility || undefined, orchestrator: false });
      print(stagedLabel(name));
    }
    more = await confirm("Add another?", false);
  }
  await completeStep("agents");
  print(paint("green", "step complete"));
}

async function stepProvider(state: WizardState, config: DuraConfig, parsed: Parsed): Promise<void> {
  print([paint("bold", ""), stepHeading("provider", "Provider setup")].join("\n"));
  const rows = await providerRows(config.models.registered);
  const configured = rows.filter((row) => row.configured);
  print("current default: " + config.models.default.provider + "/" + config.models.default.modelId);
  print("configured: " + (configured.length ? configured.map((row) => row.id + " (" + row.source + ")").join(", ") : "none"));
  const choice = has(parsed, "yes")
    ? "opencode"
    : await choose("Provider setup", [
        { label: "Use opencode-go (current" + (configured.some((row) => row.id === "opencode-go") ? ", credential found" : ", add a key") + ")", value: "opencode" },
        { label: "Add a provider by API key (" + (await builtinProviderIds()).length + " built in)", value: "add" },
        { label: "Skip for now (agents cannot answer)", value: "skip" },
      ]);
  if (choice === "opencode") {
    if (!(await models.getAuth("opencode-go").catch(() => undefined))) {
      const key = flag(parsed, "api-key") ?? (has(parsed, "api-key-stdin") ? await stdinAll() : await secret("opencode-go API key"));
      if (key) print(paint("green", "saved and verified") + " " + (await addProviderKey("opencode-go", key)).models + " models");
      else print(paint("yellow", "no credential; add one later with dura provider add opencode-go"));
    }
    const configNow = await readConfig({ fresh: true });
    if (flag(parsed, "model")) await updateConfig({ models: { default: { provider: "opencode-go", modelId: flag(parsed, "model") ?? configNow.models.default.modelId } } });
    const after = (await readConfig({ fresh: true })).models.default;
    print("default: " + after.provider + "/" + after.modelId);
  } else if (choice === "add") {
    const ids = await builtinProviderIds();
    print("");
    const id = await ask("Provider id (for example opencode-go, openai, anthropic, groq)");
    if (!ids.includes(id)) fail("not in the catalog: " + id + "\nknown: " + ids.join(", "), 2);
    const result = await addProviderKey(id, await secret("API key for " + id));
    const configNow = await readConfig({ fresh: true });
    await updateConfig({ models: { registered: [...new Set([...configNow.models.registered, id])] } });
    const chosenModel = (await ask("Default model for " + id, "")) || ((await models.getAvailable(id))[0] as { id?: string } | undefined)?.id;
    if (chosenModel) {
      await updateConfig({ models: { default: { provider: id, modelId: chosenModel } } });
      print("default: " + id + "/" + chosenModel);
    }
    print(paint("green", "saved and verified") + " " + result.models + " models");
  } else {
    print(paint("yellow", "skipped; agents will have no provider until one is configured"));
  }
  const configNow = await readConfig({ fresh: true });
  if (state.staged.length > 0 && (await confirm("Apply this default model to the agents staged in step 1?", true))) {
    // Staged agents inherit the default at materialization; recording it here makes the summary honest.
    print("staged agents will use " + configNow.models.default.provider + "/" + configNow.models.default.modelId);
  }
  await completeStep("provider");
  print(paint("green", "step complete"));
}

async function stdinAll(): Promise<string> {
  return new Promise((resolveText) => {
    let body = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (body += String(chunk)));
    process.stdin.on("end", () => resolveText(body.trim()));
  });
}

async function bindOwner(api: BotApi, parsed: Parsed): Promise<string | undefined> {
  const explicit = flag(parsed, "owner-id");
  if (explicit) {
    await setOwner(await loadUsers(), explicit);
    print(paint("green", "owner") + " " + explicit);
    return explicit;
  }
  if (!interactive()) {
    print(paint("yellow", "no --owner-id and no terminal; owner binding skipped"));
    return undefined;
  }
  const code = Math.random().toString(36).slice(2, 8).toUpperCase();
  print("Send this to @BotFather's bot now:  /start " + code);
  print(paint("dim", "waiting up to 120 seconds; or pass --owner-id next time"));
  const deadline = Date.now() + 120_000;
  let offset = 0;
  while (Date.now() < deadline) {
    const updates = await api.getUpdates(offset, 10).catch(() => []);
    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1);
      if (!update.message?.from || update.message.from.is_bot) continue;
      if ((update.message.text ?? "").trim() !== "/start " + code) continue;
      const id = String(update.message.from.id);
      const users = await setOwner(await loadUsers(), id, update.message.from.username);
      print(paint("green", "owner") + " " + id);
      return users.owner ?? id;
    }
  }
  print(paint("yellow", "owner binding timed out"));
  return undefined;
}

const discordSlug = (username: string): string => username.replace(/[^a-zA-Z0-9-]+/g, "-").toLowerCase().replace(/^-+|-+$/g, "").slice(0, 32) || "bot";

function discordInvite(applicationId: string): string {
  const bits: bigint[] = [1n << 10n, 1n << 11n, 1n << 38n, 1n << 35n, 1n << 34n, 1n << 16n, 1n << 15n, 1n << 14n, 1n << 6n, 1n << 13n, 1n << 40n, 1n << 1n, 1n << 2n, 1n << 7n];
  return "https://discord.com/oauth2/authorize?client_id=" + applicationId + "&permissions=" + bits.reduce((sum, bit) => sum | bit, 0n).toString() + "&scope=bot%20applications.commands";
}

function discordTokenFromEnv(): { token?: string; label?: string } {
  const pair = process.env.DURA_DISCORD_BOTS?.split(",").map((part) => part.trim()).find(Boolean);
  if (pair) {
    const colon = pair.indexOf(":");
    if (colon > 0) return { label: pair.slice(0, colon), token: pair.slice(colon + 1) };
    return { token: pair };
  }
  const token = process.env.DURA_DISCORD_TOKEN;
  return token ? { token } : {};
}

async function stepChat(state: WizardState, parsed: Parsed): Promise<void> {
  print(["", stepHeading("chat", "Chat surface")].join("\n"));
  const config = await readConfig({ fresh: true });
  const current = config.chat.active;
  const requested = flag(parsed, "platform");
  const choice: ChatPlatform =
    requested === "telegram" || requested === "discord"
      ? requested
      : has(parsed, "yes")
        ? current
        : ((await choose("Which chat surface should be active?", [
            { label: "Telegram bot" + (current === "telegram" ? " (current)" : ""), value: "telegram" },
            { label: "Discord bot" + (current === "discord" ? " (current)" : ""), value: "discord" },
          ])) as ChatPlatform);
  if (choice !== current) {
    await updateConfig({ chat: { active: choice } });
    await updateConfig({ setup: { verifiedAt: null } });
  }
  print(paint("dim", "Only one surface is active at a time; the other stays configured but is ignored."));
  if (choice === "telegram") await stepTelegramSurface(state, parsed);
  else await stepDiscordSurface(state, parsed);
  await completeStep(surfaceStep(choice));
  print(paint("green", "step complete"));
}

async function stepDiscordSurface(state: WizardState, parsed: Parsed): Promise<void> {
  print(["", paint("bold", "Discord setup")].join("\n"));
  const apiBase = (await readConfig()).discord.apiBase;
  let registry = await loadDiscordRegistry();
  if (registry.bots.length === 0 || has(parsed, "add-bot")) {
    let adding = registry.bots.length === 0 || (await confirm("Add another Discord bot?", true));
    while (adding) {
      const env = discordTokenFromEnv();
      const raw = flag(parsed, "discord-token") ?? env.token ?? (await secret("Discord bot token"));
      if (!raw.trim()) fail("a Discord bot token is required", 4);
      const api = new DiscordApi({ token: raw.trim(), apiBase });
      const me = await api.getMe();
      const applicationId = await api.getApplication().then((application) => application.id, () => me.id);
      const label = (await ask("Label for this bot", flag(parsed, "discord-label") ?? env.label ?? discordSlug(me.username))).toLowerCase();
      registry = await addDiscordBot({ label, token: raw.trim(), applicationId, botId: me.id, username: me.username });
      print([paint("green", "added") + " " + label + " @" + me.username, "invite: " + discordInvite(applicationId)].join("\n"));
      adding = await confirm("Add another Discord bot?", false);
    }
    registry = await setDefaultDiscordBot(await ask("Which label is the default Discord bot?", registry.default || registry.bots[0]?.label || ""));
  }
  const defaultEntry = defaultDiscordBot(registry);
  if (!defaultEntry) fail("no Discord bot configured", 4);
  const api = new DiscordApi({ token: defaultEntry.token, apiBase, label: defaultEntry.label });
  print(["invite: " + discordInvite(defaultEntry.applicationId), paint("dim", "Enable Message Content Intent in the Discord Developer Portal, then invite the bot.")].join("\n"));
  const explicitOwner = flag(parsed, "owner-id") ?? process.env.DURA_DISCORD_OWNER_ID;
  const owner = explicitOwner || (interactive() ? await ask("Owner Discord user id (right-click a user > Copy User ID)", "") : "");
  if (owner) {
    const user = await api.getUser(owner).catch(() => undefined);
    if (!user) fail("Discord user not found: " + owner, 4);
    const users = await setDiscordOwner(await loadDiscordUsers(), owner, user.username);
    print(paint("green", "owner") + " " + owner + (users.owner ? "" : " (not saved)"));
    try {
      const dm = await api.createDM(owner);
      await api.sendMessage(dm.id, { content: "dura setup: Discord is connected. DMs will reach your default agent.", allowed_mentions: { parse: [] } });
      print(paint("green", "owner DM delivered"));
    } catch {
      print(paint("yellow", "owner DM failed; invite the bot to a mutual server, then send it a DM"));
    }
  } else {
    print(paint("yellow", "no owner id; run dura init again with --owner-id or dura user owner <id>"));
  }
  for (const staged of state.staged) {
    if (staged.orchestrator) {
      const files = await createOrchestrator({ id: staged.id, name: staged.name, responsibility: staged.responsibility });
      print(paint("green", "created") + " " + files.record.id + " as the orchestrator");
    } else {
      print(paint("green", "created") + " " + (await createAgent({ id: staged.id, name: staged.name, responsibility: staged.responsibility, telegramBot: null, caller: "wizard" })).record.id);
    }
  }
  const agents = await listAgents();
  const defaultAgent = orchestratorId() ?? agents[0]?.id;
  if (defaultAgent) {
    await setDiscordBotDefaultAgent(defaultEntry.label, defaultAgent);
    print(paint("green", "default agent") + " " + defaultAgent + " (DMs and unbound threads)");
  } else {
    print(paint("yellow", "no agent yet; create one in step 1 or with dura agent create"));
  }
  print(paint("dim", "In a server use /new to create a thread for another agent; the bot is a fleet connection, not one bot per agent."));
}

async function stepTelegramSurface(state: WizardState, parsed: Parsed): Promise<void> {
  print(["", paint("bold", "Telegram setup")].join("\n"));
  let registry = await loadRegistry();
  if (registry.bots.length === 0 || has(parsed, "add-bot")) {
    let adding = registry.bots.length === 0 || (await confirm("Add another bot?", true));
    while (adding) {
      const envPair = process.env.DURA_TELEGRAM_BOTS?.split(",").map((part) => part.trim()).find(Boolean);
      const rawToken = flag(parsed, "token") ?? (envPair?.includes(":") ? envPair : undefined) ?? (await secret("Bot token from @BotFather"));
      // --token accepts label:id:secret (Telegram tokens themselves contain exactly one colon), so a
      // second colon means the caller prefixed a label. Keep the label and strip it from the token.
      const tokenParts = rawToken.split(":");
      const labelPrefix = tokenParts.length > 2 ? tokenParts[0] : undefined;
      const token = labelPrefix ? rawToken.slice(rawToken.indexOf(":") + 1) : rawToken;
      const api = new BotApi({ token, apiBase: (await readConfig()).telegram.apiBase });
      const me = await api.getMe();
      if (!me.username) fail("the bot has no username", 4);
      const fallback = me.username.replace(/_?bot$/i, "").replace(/[^a-zA-Z0-9-]+/g, "-").toLowerCase().slice(0, 32) || "bot";
      const label = (await ask("Label for this bot", labelPrefix ?? fallback)).toLowerCase();
      registry = await addBot({ label, token, botId: String(me.id), username: me.username });
      print(paint("green", "added") + " " + label + " @" + me.username);
      adding = await confirm("Add another bot?", false);
    }
    registry = await setDefaultBot(await ask("Which label is the default bot?", registry.default || registry.bots[0]?.label || ""));
  }
  const defaultEntry = defaultBot(registry);
  if (!defaultEntry) fail("no bot configured", 4);
  const api = new BotApi({ token: defaultEntry.token, apiBase: (await readConfig()).telegram.apiBase, label: defaultEntry.label });
  const owner = (await loadUsers()).owner ?? (await bindOwner(api, parsed));
  if (owner) {
    const users = await loadUsers();
    if (!users.owner) await setOwner(users, owner);
  }
  const labels = registry.bots.map((bot) => bot.label);
  const agents = await listAgents();
  print("");
  print("Assign a bot to each agent:");
  for (const staged of state.staged) {
    // One bot is one agent: reserve bots already held by existing agents, then hand out distinct labels.
    const used = new Set(agents.map((agent) => agent.telegramBot).filter((label): label is string => Boolean(label)));
    for (const entry of state.staged) {
      if (entry.telegramBot) {
        used.add(entry.telegramBot);
        continue;
      }
      const free = labels.filter((label) => !used.has(label));
      if (free.length === 0) {
        print(paint("yellow", "unpaired") + " " + entry.name + " (no bot left; it is reachable through the orchestrator)");
        continue;
      }
      entry.telegramBot = free.length === 1 ? free[0] : await choose("Bot for " + entry.name, free.map((label) => ({ label: "@" + label, value: label })));
      if (entry.telegramBot) used.add(entry.telegramBot);
    }
    for (const agent of agents) {
      if (agent.telegramBot) continue;
      const free = labels.filter((label) => !used.has(label));
      if (free.length === 0) {
        print(paint("yellow", "unpaired") + " " + agent.id + " (no bot left)");
        continue;
      }
      const picked = free.length === 1 ? free[0] : await choose("Bot for " + agent.id, free.map((label) => ({ label: "@" + label, value: label })));
      if (!picked) continue;
      if (!has(parsed, "yes") && !(await confirm("Connect " + agent.id + " to " + picked + "?", true))) continue;
      await (await import("../../../core/src/agent-admin.ts")).updateAgent({ id: agent.id, telegramBot: picked, caller: "wizard" });
      used.add(picked);
      print(paint("green", "connected") + " " + agent.id + " → " + picked);
    }
  }
  await useBotRegistry();
  for (const staged of state.staged) {
    if (staged.orchestrator) {
      const files = await createOrchestrator({ id: staged.id, name: staged.name, responsibility: staged.responsibility, ...(staged.telegramBot ? { telegramBot: staged.telegramBot } : {}) });
      print(paint("green", "created") + " " + files.record.id + " as the orchestrator on " + (files.record.telegramBot ?? "default"));
      continue;
    }
    const files = await createAgent({ id: staged.id, name: staged.name, responsibility: staged.responsibility, telegramBot: staged.telegramBot ?? null, caller: "wizard" });
    print(paint("green", "created") + " " + files.record.id + (files.record.telegramBot ? " on " + files.record.telegramBot : " (unpaired)"));
  }
}

async function stepService(parsed: Parsed): Promise<void> {
  print(["", stepHeading("service", "Service and tuning")].join("\n"));
  if (has(parsed, "no-service")) print(paint("dim", "service skipped (--no-service)"));
  else if (await confirm("Install and start the systemd user service?", true)) await runService(subArgs("install"));
  else print(paint("dim", "service skipped; start manually with dura start"));
  if (!has(parsed, "no-tune") && (await confirm("Report host memory tuning (zram/sysctl)?", true))) await runTune(subArgs("status"));
  await completeStep("service");
  print(paint("green", "step complete"));
}

async function stepTest(parsed: Parsed): Promise<void> {
  print(["", stepHeading("test", "Connection test")].join("\n"));
  if (has(parsed, "skip-test")) return print(paint("yellow", "skipped (--skip-test); setup is not verified"));
  // systemd started the unit a moment ago; give it time to open the socket before starting a second daemon.
  const started = !(await waitForDaemon(8000));
  if (started) {
    print(paint("dim", "starting the daemon for the test…"));
    await startDetached(parsed);
  }
  const client = await DaemonClient.connect(undefined, 5000);
  let result: { ok: boolean; checks: { name: string; ok: boolean; detail: string; required: boolean }[] };
  try {
    result = await client.request("verify.run", { agentPing: !has(parsed, "no-agent-ping") }, 180_000);
  } finally {
    client.close();
  }
  print(tableText(["check", "result", "detail"], result.checks.map((check) => [check.name, check.ok ? paint("green", "ok") : check.required ? paint("red", "FAIL") : paint("yellow", "warn"), check.detail])));
  if (!result.ok) {
    print(["", paint("red", "connection test failed; fix the failing check and run: dura verify")].join("\n"));
    if (started && !has(parsed, "keep-running")) await runStop(subArgs());
    process.exit(1);
  }
  await completeStep("test");
  print(["", paint("green", "setup complete and verified")].join("\n"));
  if (!(await confirm("Keep the daemon running?", true)) && started) await runStop(subArgs());
}

export const runInit = only(async ({ parsed }) => {
  if (await daemonRunning()) fail("the daemon is running; stop it first with: dura stop", 4);
  print([paint("bold", "dura-agents setup"), "home " + duraHome].join("\n"));
  if (!has(parsed, "no-migrate")) await maybeMigration();
  const state: WizardState = { staged: [] };
  let config = await readConfig({ fresh: true });
  const run: Record<Step, () => Promise<void>> = {
    agents: () => stepAgents(state, config, parsed),
    provider: () => stepProvider(state, config, parsed),
    chat: () => stepChat(state, parsed),
    service: () => stepService(parsed),
    test: () => stepTest(parsed),
  };
  for (const step of STEPS) {
    const explicitSurface = step === "chat" && Boolean(flag(parsed, "platform"));
    const done = step === "chat" ? isSurfaceComplete(config, config.chat.active) : config.setup.completed.includes(step);
    if (done && !has(parsed, "redo") && !explicitSurface) {
      print(["", paint("dim", "Step " + stepNumber(step) + " of 5 — " + TITLES[step] + ": done")].join("\n"));
      continue;
    }
    await run[step]();
    config = await readConfig({ fresh: true });
    if (step === "test") {
      print(["", paint("bold", "Ready"), "next: message your bot, or run dura status / dura monitor"].join("\n"));
      return;
    }
  }
  print(["", paint("bold", "Ready"), "next: dura verify, then message your bot"].join("\n"));
});

const RECOMMENDED: Record<string, { value: string; kernelDefault: string }> = {
  "vm.swappiness": { value: "150", kernelDefault: "60" },
  "vm.page-cluster": { value: "0", kernelDefault: "3" },
  "vm.vfs_cache_pressure": { value: "50", kernelDefault: "100" },
  "vm.watermark_boost_factor": { value: "0", kernelDefault: "15000" },
};

export const runTune = only(async ({ parsed, json: asJson }) => {
  const rows: string[][] = [];
  const missing: string[] = [];
  for (const [key, spec] of Object.entries(RECOMMENDED)) {
    const probe = await run("sysctl", ["-n", key]);
    const current = probe.code === 0 ? probe.text.trim() : undefined;
    const state = current === spec.value
      ? paint("green", "set")
      : current === undefined
        ? paint("yellow", "absent")
        : current === spec.kernelDefault
          ? paint("yellow", "kernel default")
          : paint("dim", "custom (left alone)");
    rows.push([key, current ?? "-", spec.value, state]);
    if (current === undefined || current === spec.kernelDefault) missing.push(key);
  }
  const zram = await run("zramctl", ["--noheadings", "--output", "NAME,ALGORITHM,DISKSIZE", "/dev/zram0"]);
  const zramText = zram.code === 0 ? zram.text.replace(/\s+/g, " ").trim() : "none";
  const swap = await run("swapon", ["--show", "--noheadings"]);
  const total = /MemTotal:\s+(\d+)/.exec(await readFile("/proc/meminfo", "utf8"))?.[1];
  if (asJson) return json({ sysctl: rows, zram: zramText, swap: swap.text, memTotalKb: total ? Number(total) : null, missing });
  print([
    tableText(["sysctl", "current", "recommended", "state"], rows),
    "",
    "zram        " + zramText,
    "swap        " + (swap.text.replace(/\n/g, " · ") || "none"),
    ...(total ? ["memory      " + (Number(total) / 1024 / 1024).toFixed(1) + " GiB total"] : []),
  ].join("\n"));
  if (parsed.positional[0] !== "apply") {
    if (missing.length > 0) print(paint("dim", "apply the missing values with: sudo dura tune apply --yes"));
    return;
  }
  if (!has(parsed, "yes")) fail("tune apply changes /etc/sysctl.d; pass --yes", 4);
  if (zramText === "none") print(paint("yellow", "no zram device; install zram-generator and add [zram0] zram-size=min(ram/2, 8192), compression-algorithm=zstd"));
  if (missing.length === 0) return print("nothing to change");
  const body = ["# dura-agents memory tuning (written by dura tune apply)", ...missing.map((key) => key + " = " + RECOMMENDED[key]?.value)].join("\n") + "\n";
  const target = "/etc/sysctl.d/90-dura.conf";
  const child = spawn("sudo", ["tee", target]);
  child.stdin.write(body);
  child.stdin.end();
  const code = await new Promise<number>((done) => child.on("exit", (value) => done(value ?? -1)));
  if (code !== 0) fail("could not write " + target, 1);
  const reload = await run("sudo", ["sysctl", "--system"]);
  if (reload.code !== 0) fail(reload.text || "sysctl --system failed", 1);
  print(paint("green", "applied") + " " + missing.join(", "));
});

/** Copy an older data directory into DURA_HOME. The source is never deleted. */
export const runMigrate = only(async (c) => {
  const parsed = c.parsed;
  const from = resolve(flag(parsed, "from") ?? resolve(repoRoot, "data"));
  const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
  if (!(await exists(from))) fail("no data directory at " + from, 4);
  const sourceDb = resolve(from, "app.sqlite");
  const hasDb = await exists(sourceDb);
  const destDb = resolve(duraHome, "app.sqlite");
  const destHas = await exists(destDb);
  if (destHas && !has(parsed, "force")) fail("destination already has data (" + destDb + "); pass --force to back it up and replace the copy", 4);
  const present: string[] = [];
  for (const name of ["app.sqlite", "agents", "artifacts", "vault", "tmp", "browser", "sessions.json", "schedules.json", "mesh.json", "usage.jsonl", "credentials.json", "display.json"]) {
    if (await exists(resolve(from, name))) present.push(name);
  }
  if (has(parsed, "dry-run")) {
    return out(c, { from, home: duraHome, present }, ["would copy from " + from + " to " + duraHome + ":", ...present.map((name) => "  " + name)].join("\n"));
  }
  await mkdir(duraHome, { recursive: true, mode: 0o700 });
  if (destHas) {
    const backup = duraHome + ".bak." + new Date().toISOString().replace(/[:.]/g, "-");
    await rename(duraHome, backup).catch(async () => undefined);
    await mkdir(duraHome, { recursive: true, mode: 0o700 });
    print("backed up the previous home to " + backup);
  }
  if (hasDb) {
    // Fold the WAL into the main file before copying, then verify the copy. A WAL copied without
    // its header is a database that looks fine and is missing the newest work.
    const db = new DatabaseSync(sourceDb);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
  }
  for (const name of present) await cp(resolve(from, name), resolve(duraHome, name), { recursive: true, force: true, errorOnExist: false });
  if (hasDb) {
    const db = new DatabaseSync(destDb, { readOnly: true });
    try {
      const result = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
      if (result?.integrity_check !== "ok") fail("the copied database failed integrity_check: " + String(result?.integrity_check), 1);
    } finally {
      db.close();
    }
  }
  const agents = await listAgents();
  const size = await stat(destDb).then((entry) => entry.size).catch(() => 0);
  out(c, { from, home: duraHome, copied: present, agents: agents.length, dbBytes: size }, [
    paint("green", "migrated") + " " + present.length + " entries into " + duraHome,
    "agents " + agents.length + " · database " + bytes(size),
    paint("dim", "the source is untouched; reassign agents to bots with: dura agent set <id> bot=<label>"),
  ].join("\n"));
});
