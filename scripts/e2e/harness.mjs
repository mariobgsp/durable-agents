/**
 * E2E harness: a throwaway home, a fake Bot API, five fake agents' worth of infrastructure when a
 * scenario asks for it, and a real daemon. Everything is deterministic and offline: DURA_E2E swaps
 * every model provider for the faux provider, and the Telegram base URL points at the fake server.
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Ipc, sleep } from "./ipc.mjs";
import { startFakeTelegram } from "./fake-telegram.mjs";
import { startFakeDiscord } from "./fake-discord.mjs";

export { Ipc, sleep };

const ROOT = resolve(import.meta.dirname, "../..");
const TOOLS = ["read", "write", "edit", "bash", "terminal", "coding", "codemode", "browser", "vault", "question", "discord", "create_file", "create_pdf", "publish_file"];

async function writeAgent(home, agent, defaultBot) {
  const dir = resolve(home, "agents", agent.id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    resolve(dir, "agent.json"),
    JSON.stringify(
      {
        id: agent.id,
        name: agent.name,
        provider: "e2e",
        modelId: "faux-vision",
        thinkingLevel: "off",
        tools: agent.tools ?? TOOLS,
        permissions: "full",
        cwd: resolve(home, "work"),
        enabled: true,
        mesh: agent.mesh ?? "full",
        ...(agent.telegramBot ?? defaultBot ? { telegramBot: agent.telegramBot ?? defaultBot } : {}),
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(resolve(dir, "AGENT.md"), agent.agentMd ?? "# Role\n\n" + agent.name + ".\n");
  await writeFile(resolve(dir, "SOUL.md"), agent.soulMd ?? "# Who you are\n\n" + agent.name + ".\n");
}

async function writeBotRegistry(home, platform, bots, owner) {
  const botEntry = (bot) =>
    platform === "discord"
      ? { label: bot.label, token: bot.token, applicationId: bot.applicationId ?? "app-" + bot.label, botId: String(bot.id), username: bot.username, enabled: true }
      : { label: bot.label, token: bot.token, botId: String(bot.id), username: bot.username, enabled: true };
  await writeFile(
    resolve(home, "secrets", platform + ".json"),
    JSON.stringify({ version: 1, default: bots[0].label, bots: bots.map(botEntry) }, null, 2) + "\n",
    { mode: 0o600 },
  );
  await mkdir(resolve(home, platform), { recursive: true, mode: 0o700 });
  await writeFile(
    resolve(home, platform, "users.json"),
    JSON.stringify({ owner, users: [{ id: owner, role: "owner", addedAt: Date.now() }], pending: [] }, null, 2) + "\n",
    { mode: 0o600 },
  );
}

function defaultBots(platform) {
  return platform === "discord"
    ? [{ label: "main", username: "durabot", id: "9001", token: "discord-test-token", applicationId: "app-main" }]
    : [{ label: "main", username: "mainbot", id: 1001, token: "1001:test-token" }];
}

/** Pure span summarizer (exported for the assert-based self-check; spanSummary delegates). */
export function summarizeSpans(spanList) {
  const byCategory = {};
  for (const span of spanList) byCategory[span.category] = (byCategory[span.category] ?? 0) + span.ms;
  return { spans: [...spanList], byCategory };
}

export async function startHarness(options = {}) {
  const home = await mkdtemp(resolve(tmpdir(), "dura-e2e-"));
  await mkdir(resolve(home, "work"), { recursive: true });
  const platform = options.platform ?? "telegram";
  const otherPlatform = options.alsoConfigure;
  const fake = options.fake ?? (platform === "discord" ? await startFakeDiscord() : await startFakeTelegram());
  const otherFake = otherPlatform
    ? (options.otherFake ?? (otherPlatform === "discord" ? await startFakeDiscord() : await startFakeTelegram()))
    : undefined;
  const bots = options.bots ?? defaultBots(platform);
  const otherBots = otherFake ? (options.otherBots ?? defaultBots(otherPlatform)) : [];
  for (const bot of bots) fake.addBot(bot);
  for (const bot of otherBots) otherFake.addBot(bot);
  const owner = options.owner ?? "100";

  await mkdir(resolve(home, "secrets"), { recursive: true, mode: 0o700 });
  if (platform === "telegram" || otherPlatform === "telegram") {
    await writeBotRegistry(home, "telegram", platform === "telegram" ? bots : otherBots, owner);
  }
  if (platform === "discord" || otherPlatform === "discord") {
    await writeBotRegistry(home, "discord", platform === "discord" ? bots : otherBots, owner);
  }

  const agents = options.agents ?? [{ id: "helper", name: "Helper" }];
  for (const [index, agent] of agents.entries()) {
    await writeAgent(home, agent, platform === "telegram" && index === 0 ? bots[0]?.label : undefined);
  }

  const telegramFake = platform === "telegram" ? fake : otherPlatform === "telegram" ? otherFake : undefined;
  const discordFake = platform === "discord" ? fake : otherPlatform === "discord" ? otherFake : undefined;
  const telegramBots = platform === "telegram" ? bots : otherBots;
  const discordBots = platform === "discord" ? bots : otherBots;

  await writeFile(
    resolve(home, "config.json"),
    JSON.stringify(
      {
        version: 1,
        orchestrator: { agentId: options.orchestrator ?? null },
        models: { registered: ["e2e"], default: { provider: "e2e", modelId: "faux-vision" } },
        defaults: { cwd: resolve(home, "work"), permissions: "full", telegramBot: telegramBots[0]?.label ?? "main", tools: TOOLS },
        limits: { maxConcurrentRuns: 5, queuedRuns: 20, maxAgents: 25, maxBots: 10, codemodeMemoryMb: 128, browserIdleMinutes: 5 },
        // Retention runs at every boot. A scenario that ages a thread past the default window would
        // have it pruned by the boot sweep before the command under test ever ran, so it can hold
        // retention back here and lower the window at runtime.
        storage: { auto: true, pruneAfterDays: 3, purgeAfterDays: 3, intervalHours: 6, ...(options.storage ?? {}) },
        chat: { active: platform },
        telegram: {
          apiBase: telegramFake?.base ?? "https://api.telegram.org",
          defaultBot: telegramBots[0]?.label ?? "main",
          allowGroups: true,
          topics: false,
          editIntervalMs: 300,
          broadcastBoot: false,
          notifyOnAgentDocChange: false,
          askBotOnAgentCreate: false,
        },
        discord: {
          apiBase: discordFake?.base ?? "https://discord.com/api/v10",
          gatewayUrl: discordFake?.gatewayUrl ?? "wss://gateway.discord.gg",
          defaultBot: discordBots[0]?.label ?? "main",
          allowGuilds: true,
          requireMention: true,
          editIntervalMs: 200,
          ownerChannelId: null,
          agentTools: true,
          moderation: { auditChannelId: options.auditChannelId ?? null, dmTargets: false, agentTools: options.agentModeration ?? false },
        },
        logging: { level: "info", maxBytes: 5 * 1024 * 1024, keep: 1 },
        service: { systemd: false },
        tui: { allowCreate: false },
        setup: { completed: [], verifiedAt: null },
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  const scriptPath = resolve(home, "script.json");
  await writeFile(scriptPath, JSON.stringify(options.script ?? [{ text: "Hello from the faux model." }], null, 2) + "\n");

  let child; // eslint-disable-line prefer-const
  let log = "";
  const readyPath = resolve(home, "run", "ready.json");

  // Wall-time span breakdown (measurement only, no behavior change). Categories, all Date.now().
  // Bounds-only by design: the harness cannot see daemon internals, so "ipc" and "wait" spans
  // bound server time (LLM/stream + SQLite/JSON IO) without splitting it. Splitting LLM vs
  // storage needs daemon-side timing, which would change daemon behavior and is out of scope.
  // - "boot": daemon spawn-to-ready (local process start).
  // - "ipc": harness<->daemon socket round-trips (upper bound, includes server-side work).
  // - "wait": waitFor polls (model/stream + storage + transport, server-side; bounds only).
  // - "transport": fake Bot API inject calls (transport edge, harness side).
  const spans = [];
  const timed = async (category, label, fn) => {
    const start = Date.now();
    try {
      return await fn();
    } finally {
      spans.push({ category, label, ms: Date.now() - start });
    }
  };
  const spanSummary = () => summarizeSpans(spans);
  // Time IPC round-trips without changing call semantics: same promise, same rejection.
  const instrument = (target) => {
    if (target.__timed) return target;
    const inner = target.request.bind(target);
    target.request = (method, params) => timed("ipc", method, () => inner(method, params));
    target.__timed = true;
    return target;
  };

  /**
   * Start the daemon against `home` and wait for its ready file.
   *
   * Factored out because a restart is a real behaviour to test: the durable store, the transport state
   * file and the fake API all survive, and only the process is replaced.
   */
  const launch = async (options = {}) => {
    if (child && child.exitCode === null) {
      // A hard restart is the crash: no goodbye can be written, and the chats have to be told afterwards
      // instead of before. The soft path gives the daemon room to announce and persist first.
      child.kill(options.hard ? "SIGKILL" : "SIGTERM");
      await sleep(options.hard ? 200 : 2000);
      if (child.exitCode === null) child.kill("SIGKILL");
      await sleep(200);
    }
    // A ready file from the previous process would let this launch look ready before it is.
    await rm(readyPath, { force: true });
    log = "";
    child = spawn(process.execPath, ["packages/cli/bin/dura.ts", "start", "--foreground"], {
      cwd: ROOT,
      env: { ...process.env, DURA_HOME: home, DURA_E2E: "1", DURA_E2E_SCRIPT_FILE: scriptPath, DURA_LOG_LEVEL: "info" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => (log += String(chunk)));
    child.stderr.on("data", (chunk) => (log += String(chunk)));

    const deadline = Date.now() + 30_000;
    let ready;
    while (Date.now() < deadline) {
      try {
        ready = JSON.parse(await readFile(readyPath, "utf8"));
        if (ready.pid) break;
      } catch {
        /* not yet */
      }
      if (child.exitCode !== null) throw new Error("daemon exited during startup:\n" + log);
      await sleep(120);
    }
    if (!ready) {
      child.kill("SIGKILL");
      throw new Error("daemon did not become ready:\n" + log);
    }
  };

  await timed("boot", "daemon launch", launch);

  let client = instrument(await Ipc.connect(resolve(home, "run", "daemon.sock")));

  // All harness-side injects go through here so the "transport" span is complete on both
  // platforms. Scenarios calling h.fake.inject directly bypass timing: their injects stay
  // outside the breakdown (documented bounds-only gap, not a behavior change).
  const send = (label, ...args) => {
    const start = Date.now();
    try {
      return fake.inject(label, ...args);
    } finally {
      spans.push({ category: "transport", label: "inject", ms: Date.now() - start });
    }
  };
  const messageId = { value: 1 };
  const text = (label, chatId, messageText, extra = {}) => {
    const id = messageId.value++;
    send(label, {
      update_id: id,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
        from: { id: Number(owner), is_bot: false, username: "owner" },
        text: messageText,
        ...extra,
      },
    });
    return id;
  };

  const discordNext = { value: 1 };
  const discordAuthor = (id = owner, bot = false) => ({ id, username: id === owner ? "owner" : "user-" + id, bot });
  const discordMessage = (label, channelId, content, extra = {}) => {
    const id = "m" + discordNext.value++;
    send(label, "MESSAGE_CREATE", {
      id,
      channel_id: channelId,
      ...(extra.guildId === false ? {} : { guild_id: extra.guildId ?? "g1" }),
      author: extra.author ?? discordAuthor(),
      content,
      timestamp: new Date().toISOString(),
      edited_timestamp: null,
      type: 0,
      attachments: extra.attachments ?? [],
      mentions: extra.mentions ?? [],
    });
    return id;
  };
  const discordDM = (label, content, extra = {}) => discordMessage(label, "dm-" + owner, content, { ...extra, guildId: false });
  const discordThreadMessage = (label, threadId, content, extra = {}) => discordMessage(label, threadId, content, extra);
  const discordInteract = (label, type, data, extra = {}, channel) => {
    const id = "i" + discordNext.value++;
    const channelId = extra.channelId ?? channel;
    send(label, "INTERACTION_CREATE", {
      id,
      application_id: extra.applicationId ?? "app-main",
      type,
      data,
      channel_id: channelId,
      guild_id: extra.guildId ?? "g1",
      member: { user: discordAuthor(extra.userId ?? owner), roles: [] },
      token: "itok-" + id,
      ...(type === 3
        ? { message: { id: extra.messageId ?? "m1", channel_id: channelId, author: { id: "9001", username: "durabot", bot: true }, content: "", type: 0, attachments: [], timestamp: new Date().toISOString() } }
        : {}),
    });
    return id;
  };
  const discordSlash = (label, name, options = [], extra = {}) => discordInteract(label, 2, { name, options }, extra, "c1");
  const discordClick = (label, customId, extra = {}) =>
    discordInteract(label, 3, { custom_id: customId, component_type: 2 }, extra, "dm-" + owner);

  // `await` the predicate: an async one used to resolve to a Promise, which is always truthy, so every
  // `waitFor(async () => …)` returned on the first tick and asserted nothing.
  const waitFor = async (predicate, timeoutMs = 25_000, describe = "condition") =>
    timed("wait", describe, async () => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const hit = await predicate();
        if (hit) return hit;
        await sleep(100);
      }
      throw new Error("timed out waiting for " + describe + "\n" + log.split("\n").slice(-15).join("\n"));
    });

  return {
    home,
    owner,
    platform,
    fake,
    otherFake,
    otherBots,
    telegramFake,
    discordFake,
    agents,
    // A getter, not a snapshot: restart() swaps the connection underneath, and a scenario that reads
    // h.client afterwards must not keep talking to the dead socket.
    get client() {
      return client;
    },
    log: () => log,
    send,
    text,
    discordMessage,
    discordDM,
    discordThreadMessage,
    discordSlash,
    discordClick,
    waitFor,
    spans,
    timed,
    spanSummary,
    /**
     * Wait until no thread is active any more.
     *
     * A restart re-derives activity with a grace period, so a prune issued immediately after one can
     * see a thread still marked active and skip it. Waiting for the fleet to report no work is the
     * same condition the prune uses.
     */
    settle: async (timeoutMs = 20_000) => {
      await sleep(400);
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const snapshot = await client.request("fleet.snapshot");
        if ((snapshot?.totals?.working ?? 0) === 0) return;
        await sleep(100);
      }
      throw new Error("threads stayed active");
    },
    /**
     * Age one stored thread, the way time would.
     *
     * A store answers reads from its in-memory map, so a row written behind a running daemon is not
     * observed; the caller restarts after this. That is the same rule a real restart follows, which is
     * what makes the assertion meaningful.
     */
    ageSession: async (id, patch) => {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(resolve(home, "app.sqlite"));
      try {
        const row = db.prepare("SELECT value FROM state_rows WHERE store = 'sessions' AND id = ?").get(String(id));
        if (!row) throw new Error("no stored session " + id);
        const record = JSON.parse(String(row.value));
        Object.assign(record, patch);
        db.prepare("UPDATE state_rows SET value = ? WHERE store = 'sessions' AND id = ?").run(JSON.stringify(record), String(id));
      } finally {
        db.close();
      }
    },
    /** Replace the process, keep the home: the durable run and the transport state must survive it. */
    restart: async (options = {}) => {
      client.close();
      await timed("boot", "daemon relaunch", () => launch(options));
      client = instrument(await Ipc.connect(resolve(home, "run", "daemon.sock")));
      return client;
    },
    stop: async () => {
      try {
        await client.request("shutdown");
      } catch {
        /* already gone */
      }
      client.close();
      await sleep(500);
      child.kill("SIGTERM");
      await sleep(300);
      if (child.exitCode === null) child.kill("SIGKILL");
      if (options.keepHome !== true) await rm(home, { recursive: true, force: true });
      if (options.keepFake !== true) {
        await fake.close();
        if (otherFake) await otherFake.close();
      }
    },
  };
}

/** One standard scenario: start the harness, run the body, always stop. */
export function scenario(name, options, body) {
  return {
    name,
    async run() {
      const h = await startHarness(options);
      try {
        await body(h);
      } finally {
        await h.stop();
      }
    },
  };
}

export { ROOT };
